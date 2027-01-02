//! wasm32 bindings for cachekit-core (Cloudflare Workers).
//!
//! Mirrors the NAPI surface in ../cachekit-core-ts so the SDK's
//! `EncryptionManager` and `ByteStorage` consumers work unchanged on Workers:
//! same function names, same TenantKeys pattern (keys derived once, held in
//! Rust/wasm memory, zeroized on free), same counter-nonce encryptor.
//!
//! Security nuance (documented in the SDK): wasm linear memory is a
//! host-readable ArrayBuffer, so "keys stay in Rust memory" is weaker than
//! under NAPI. On Workers, the host is your own isolate, making this roughly
//! JS-heap-equivalent in threat model; zeroize-on-drop (via `free()`) still
//! gives deterministic cleanup.

#![deny(clippy::all)]

use blake2::digest::consts::{U16, U32};
use blake2::{Blake2b, Digest};
use wasm_bindgen::prelude::*;

use cachekit_core::encryption::key_derivation::{
    derive_tenant_keys as core_derive_tenant_keys, TenantKeys as CoreTenantKeys,
};
use cachekit_core::encryption::{derive_domain_key, Keyring, ZeroKnowledgeEncryptor};
use cachekit_core::ByteStorage as CoreByteStorage;
use zeroize::Zeroizing;

// Security limits to prevent DoS — identical to the NAPI crate.
const MAX_PLAINTEXT_SIZE: usize = 100 * 1024 * 1024; // 100 MB
const MAX_CIPHERTEXT_SIZE: usize = MAX_PLAINTEXT_SIZE + 1024; // plaintext + nonce + tag overhead
const MAX_AAD_SIZE: usize = 64 * 1024; // 64 KB

fn validate_encryption_input(plaintext_len: usize, aad_len: usize) -> Result<(), JsError> {
    if plaintext_len > MAX_PLAINTEXT_SIZE {
        return Err(JsError::new(&format!(
            "Plaintext exceeds maximum size of {MAX_PLAINTEXT_SIZE} bytes"
        )));
    }
    if aad_len > MAX_AAD_SIZE {
        return Err(JsError::new(&format!(
            "AAD exceeds maximum size of {MAX_AAD_SIZE} bytes"
        )));
    }
    Ok(())
}

fn validate_decryption_input(ciphertext_len: usize, aad_len: usize) -> Result<(), JsError> {
    if ciphertext_len > MAX_CIPHERTEXT_SIZE {
        return Err(JsError::new(&format!(
            "Ciphertext exceeds maximum size of {MAX_CIPHERTEXT_SIZE} bytes"
        )));
    }
    if aad_len > MAX_AAD_SIZE {
        return Err(JsError::new(&format!(
            "AAD exceeds maximum size of {MAX_AAD_SIZE} bytes"
        )));
    }
    Ok(())
}

/// cachekit-core-wasm crate version.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// `digest` as lowercase hex. Built here because a string costs less to return
/// than a Uint8Array would to return and hex-encode in JS.
fn to_hex(digest: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(2 * digest.len());
    for byte in digest {
        hex.push(DIGITS[usize::from(byte >> 4)] as char);
        hex.push(DIGITS[usize::from(byte & 15)] as char);
    }
    hex
}

/// Unkeyed BLAKE2b-256 of `data`, as 64 lowercase hex characters: the cache-key
/// hash, which the SDK otherwise computes in JS with identical output. Mirrors
/// the NAPI crate's `blake2b256Hex`.
///
/// `data` is a copy of the caller's bytes in wasm linear memory, which outlives
/// the call: it holds a key's arguments, so it is wiped before it is freed, as
/// the SDK wipes its own encoder buffer. The hasher's own buffer is not: its
/// last block of input, up to 128 bytes and so all of a short key, stays on
/// the stack in linear memory until later calls overwrite it. (The inputs to
/// `pack` and `encryptWithTenantKeys` stay in linear memory too, as heap copies
/// freed unwiped.)
#[wasm_bindgen(js_name = blake2b256Hex)]
pub fn blake2b256_hex(data: Vec<u8>) -> String {
    to_hex(&Blake2b::<U32>::digest(&*Zeroizing::new(data)))
}

/// Unkeyed BLAKE2b-128 of `data`, as 32 lowercase hex characters: the key's
/// digest in log lines. BLAKE2b hashes its output length in, so this is not a
/// prefix of `blake2b256Hex`. Mirrors the NAPI crate's `blake2b128Hex`.
///
/// `data` is copied in and wiped as in `blake2b256Hex`.
#[wasm_bindgen(js_name = blake2b128Hex)]
pub fn blake2b128_hex(data: Vec<u8>) -> String {
    to_hex(&Blake2b::<U16>::digest(&*Zeroizing::new(data)))
}

/// ByteStorage provides LZ4 compression with xxHash3-64 integrity verification.
///
/// Thin wrapper around cachekit-core's ByteStorage — the full msgpack
/// envelope (compressed_data, checksum, original_size, format). Envelopes
/// interoperate with the NAPI binding and every other SDK (each reads the
/// others'), but LZ4 output bytes can differ for inputs of about 64 KiB and up.
#[wasm_bindgen]
pub struct ByteStorage {
    inner: CoreByteStorage,
}

impl Default for ByteStorage {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl ByteStorage {
    /// Create a new ByteStorage instance.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: CoreByteStorage::new(None),
        }
    }

    /// Pack data with LZ4 compression and xxHash3-64 integrity checksum.
    pub fn pack(&self, data: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner
            .store(data, None)
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Unpack data, verifying xxHash3-64 integrity and decompressing LZ4.
    pub fn unpack(&self, packed: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner
            .retrieve_data(packed)
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Validate packed data without extracting.
    pub fn validate(&self, packed: &[u8]) -> bool {
        self.inner.validate(packed)
    }
}

/// Key derivation using HKDF-SHA256 (RFC 5869). Same validation as NAPI.
///
/// The master key arrives as a JS handle and the derived key leaves as a new
/// JS `Uint8Array`, so neither crosses through a linear-memory buffer that is
/// freed unwiped (the `&[u8]` argument and `Vec<u8>` return ABIs both do).
/// The staging copy and this function's copy of the derived key are wiped on
/// every return path. HKDF's own working buffers, the derived key returned by
/// value included, stay on the wasm stack until later calls overwrite them.
/// The Workers SDK takes its AES key from here once per manager.
#[wasm_bindgen(js_name = deriveKey)]
pub fn derive_key(
    master_key: js_sys::Uint8Array,
    domain: &str,
    tenant_salt: &str,
) -> Result<js_sys::Uint8Array, JsError> {
    // Checked before the copy: linear memory never shrinks, so copying an
    // oversized array first would grow it for good.
    if master_key.length() != 32 {
        return Err(JsError::new(&format!(
            "Master key must be 32 bytes, got {}",
            master_key.length()
        )));
    }
    let master_key = Zeroizing::new(master_key.to_vec());
    if domain.is_empty() {
        return Err(JsError::new(
            "Domain cannot be empty - domain separation required for security",
        ));
    }
    if tenant_salt.is_empty() {
        return Err(JsError::new(
            "tenant_salt cannot be empty - each tenant must have unique salt",
        ));
    }

    let derived = Zeroizing::new(
        derive_domain_key(&master_key, domain, tenant_salt.as_bytes())
            .map_err(|e| JsError::new(&e.to_string()))?,
    );
    Ok(js_sys::Uint8Array::from(&derived[..]))
}

/// Per-tenant derived keys with automatic zeroization.
///
/// Keys are derived once and stay in wasm linear memory — zeroized when the
/// handle is freed (explicitly via `free()`, or by the FinalizationRegistry
/// wasm-bindgen registers). Clone is intentionally NOT implemented.
/// The embedded encryptor is reused for counter-nonce consistency
/// (matches the NAPI binding and Python's EncryptionWrapper pattern).
#[wasm_bindgen]
pub struct TenantKeys {
    inner: CoreTenantKeys,
    encryptor: ZeroKnowledgeEncryptor,
    /// Decrypt keyring, present only during a rotation grace window
    /// (previousMasterKeys configured). None keeps the single-key decrypt
    /// path on the pre-derived tenant key. All keyring material zeroizes
    /// on drop inside cachekit-core.
    keyring: Option<Keyring>,
    /// Keyring entries actually built (1 current + decrypt-only keys).
    /// Exposed so the SDK can attest that rotation config survived the
    /// FFI boundary — an older binding would silently drop the argument.
    keyring_entries: u32,
}

#[wasm_bindgen]
impl TenantKeys {
    /// Get the tenant ID these keys were derived for.
    #[wasm_bindgen(getter, js_name = tenantId)]
    pub fn tenant_id(&self) -> String {
        self.inner.tenant_id.clone()
    }

    /// Get the encryption key fingerprint (safe to log/expose).
    #[wasm_bindgen(js_name = encryptionFingerprint)]
    pub fn encryption_fingerprint(&self) -> Vec<u8> {
        self.inner.encryption_fingerprint().to_vec()
    }

    /// Get the current nonce counter value (rotate before 2^32).
    ///
    /// Returned as f64: the counter saturates at 2^32, well inside f64's
    /// exact-integer range, and JS callers expect `number` (not BigInt).
    #[wasm_bindgen(js_name = getNonceCounter)]
    pub fn get_nonce_counter(&self) -> f64 {
        self.encryptor.get_nonce_counter() as f64
    }

    /// Number of keyring entries built at derivation (1 current key +
    /// decrypt-only previous keys) — SDK attestation that rotation config
    /// survived the boundary; identical to the NAPI binding.
    #[wasm_bindgen(js_name = keyringEntryCount)]
    pub fn keyring_entry_count(&self) -> u32 {
        self.keyring_entries
    }

    /// Forwards cachekit-core's AES hardware detection — `false` on wasm32
    /// (no AES instructions); present so the handle matches the NAPI binding.
    #[wasm_bindgen(js_name = hardwareAccelerationEnabled)]
    pub fn hardware_acceleration_enabled(&self) -> bool {
        self.encryptor.hardware_acceleration_enabled()
    }
}

/// Derive per-tenant keys using HKDF-SHA256.
///
/// Matches Python's `derive_tenant_keys()` and the NAPI binding exactly:
/// encryption_key ("encryption"), authentication_key ("authentication"),
/// cache_key_salt ("cache_keys").
/// `previous_master_keys` (optional) holds decrypt-only previous master keys
/// (max 3, each 32 bytes) retained during a key-rotation grace window —
/// identical semantics to the NAPI binding.
#[wasm_bindgen(js_name = deriveTenantKeys)]
pub fn derive_tenant_keys(
    master_key: js_sys::Uint8Array,
    tenant_id: &str,
    previous_master_keys: Option<Vec<js_sys::Uint8Array>>,
) -> Result<TenantKeys, JsError> {
    // Taken as a JS handle, not &[u8]: the &[u8] ABI would copy the current
    // master key into linear memory and free it unwiped. Copying here under
    // Zeroizing keeps every staging copy wiped on all return paths — same
    // treatment as the previous keys below.
    let master_key = Zeroizing::new(master_key.to_vec());
    if master_key.len() != 32 {
        return Err(JsError::new(&format!(
            "Master key must be exactly 32 bytes, got {}",
            master_key.len()
        )));
    }
    if tenant_id.is_empty() {
        return Err(JsError::new("tenant_id cannot be empty"));
    }

    // Copying out of JS memory is unavoidable here (js_sys::Uint8Array is not
    // linear memory); Zeroizing wipes the staging copies on every return path,
    // including the length-check early returns below.
    let previous: Vec<Zeroizing<Vec<u8>>> = previous_master_keys
        .unwrap_or_default()
        .iter()
        .map(|key| Zeroizing::new(key.to_vec()))
        .collect();
    for key in &previous {
        if key.len() != 32 {
            return Err(JsError::new(&format!(
                "Previous master key must be exactly 32 bytes, got {}",
                key.len()
            )));
        }
    }
    // Keyring only exists during a rotation grace window; None keeps the
    // pre-derived single-key decrypt path. Keyring::new re-validates the
    // cap (3) and the current-key collision (config errors).
    let keyring = if previous.is_empty() {
        None
    } else {
        let refs: Vec<&[u8]> = previous.iter().map(|k| k.as_slice()).collect();
        Some(Keyring::new(&master_key, &refs).map_err(|e| JsError::new(&e.to_string()))?)
    };

    let inner = core_derive_tenant_keys(&master_key, tenant_id)
        .map_err(|e| JsError::new(&e.to_string()))?;
    let encryptor = ZeroKnowledgeEncryptor::new().map_err(|e| JsError::new(&e.to_string()))?;

    let keyring_entries = 1 + previous.len() as u32;
    Ok(TenantKeys {
        inner,
        encryptor,
        keyring,
        keyring_entries,
    })
}

/// Encrypt plaintext using TenantKeys (keys stay in wasm memory).
///
/// Ciphertext format: [nonce(12)][ciphertext][auth_tag(16)] — byte-identical
/// to the native ring path and the Python/Rust SDKs.
#[wasm_bindgen(js_name = encryptWithTenantKeys)]
pub fn encrypt_with_tenant_keys(
    plaintext: &[u8],
    aad: &[u8],
    tenant_keys: &TenantKeys,
) -> Result<Vec<u8>, JsError> {
    validate_encryption_input(plaintext.len(), aad.len())?;

    tenant_keys
        .encryptor
        .encrypt_aes_gcm(plaintext, &tenant_keys.inner.encryption_key, aad)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Decrypt ciphertext using TenantKeys (keys stay in wasm memory).
///
/// With previous master keys configured (rotation grace window), decryption
/// runs cachekit-core's keyring loop: sequential attempts, current key
/// first, identical AAD every attempt — identical to the NAPI binding.
#[wasm_bindgen(js_name = decryptWithTenantKeys)]
pub fn decrypt_with_tenant_keys(
    ciphertext: &[u8],
    aad: &[u8],
    tenant_keys: &TenantKeys,
) -> Result<Vec<u8>, JsError> {
    validate_decryption_input(ciphertext.len(), aad.len())?;

    match &tenant_keys.keyring {
        Some(keyring) => keyring
            .decrypt(
                &tenant_keys.encryptor,
                ciphertext,
                &tenant_keys.inner.tenant_id,
                aad,
            )
            .map_err(|e| JsError::new(&e.to_string())),
        None => tenant_keys
            .encryptor
            .decrypt_aes_gcm(ciphertext, &tenant_keys.inner.encryption_key, aad)
            .map_err(|e| JsError::new(&e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The protocol's File-backend vectors, as the SDK vendors them.
    const FILE_BACKEND: &str =
        include_str!("../../cachekit/test/protocol/fixtures/file-backend.json");

    /// Every value of a string field, in order. The fixture has one field per
    /// line and no escapes in these two, so this needs no JSON parser.
    fn field(name: &str) -> Vec<&'static str> {
        let prefix = format!("\"{name}\": \"");
        FILE_BACKEND
            .lines()
            .filter_map(|line| line.trim().strip_prefix(prefix.as_str()))
            .map(|rest| rest.trim_end_matches(',').trim_end_matches('"'))
            .inspect(|value| assert!(!value.contains('\\'), "escaped: {value}"))
            .collect()
    }

    #[test]
    fn blake2b128_gives_the_file_backend_names() {
        let (keys, names) = (field("key_utf8"), field("filename"));
        assert_eq!(keys.len(), 12);
        assert_eq!(names.len(), 12);
        for (key, name) in keys.iter().zip(names) {
            assert_eq!(blake2b128_hex(key.as_bytes().to_vec()), name, "{key}");
        }
    }

    #[test]
    fn blake2b128_is_not_a_prefix_of_blake2b256() {
        let data = b"test-key".to_vec();
        assert!(!blake2b256_hex(data.clone()).starts_with(&blake2b128_hex(data)));
    }
}
