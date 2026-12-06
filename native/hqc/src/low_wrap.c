/*
 * HQC-256 KEM wrappers over the reference implementation's own KEM
 * (src/common/hqc-kem.c, HQC v5.1).
 *
 * Upstream exposes keygen and encapsulation only through functions that
 * draw their randomness from a caller-linked randombytes(). The internal
 * functions that take that randomness as arguments are static, so this
 * file includes hqc-kem.c (prepare-source.sh moves it out of src/common so
 * that it is compiled here alone) and calls them directly. Nothing in the
 * upstream code is changed:
 *
 *   keygen  hqc_kem_keygen_internal(ek, dk, seed): deterministic in the
 *           32-byte seed. The decapsulation key IS that seed (dk_kem =
 *           seed_kem), so the secret key is 32 bytes.
 *   encaps  hqc_kem_encaps_internal(K, c, ek, m, salt): m (32 bytes) and
 *           salt (16 bytes) come from the caller, in that order, the order
 *           upstream draws them in. hqc_kem_enc_wrap draws them from the OS.
 *   decaps  hqc_kem_decaps: constant time, implicit rejection.
 *
 * The reference code has no global state, so every call is independent and
 * may run on any thread. randombytes() is defined to fail: no path here
 * reaches it, and if one ever did it would return an error rather than
 * draw entropy nobody chose.
 *
 * Every wrapper returns 0 on success and writes only into caller-allocated
 * buffers.
 */

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "wrapper.h"
#include "crypto_memset.h"
#include "hqc_portability.h" /* hqc_getrandom: OS entropy */

/* The upstream KEM, with randombytes() renamed so that the only definition
   is the failing one below. */
#define randombytes hqc_wrap_randombytes
#include "hqc-kem.c.inc"
#undef randombytes

int hqc_wrap_randombytes(uint8_t *out, size_t outlen) {
    (void)out;
    (void)outlen;
    return -1;
}

int hqc_kem_keypair_wrap(const uint8_t seed[SEED_BYTES],
                         uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                         uint8_t sk[CRYPTO_SECRETKEYBYTES]) {
    return hqc_kem_keygen_internal(pk, sk, seed) == 0 ? 0 : -1;
}

int hqc_kem_enc_derand_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                            uint8_t ss[CRYPTO_BYTES],
                            const uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                            const uint8_t entropy[HQC_ENC_ENTROPY_BYTES]) {
    /* hqc_pke_encrypt reads m as 64-bit words: give it an aligned copy. */
    uint64_t m[PARAM_K / 8];
    memcpy(m, entropy, PARAM_K);
    int8_t rc = hqc_kem_encaps_internal(ss, ct, pk, (const uint8_t *)m, entropy + PARAM_K);
    memset_zero(m, sizeof m);
    return rc == 0 ? 0 : -1;
}

int hqc_kem_enc_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     uint8_t ss[CRYPTO_BYTES],
                     const uint8_t pk[CRYPTO_PUBLICKEYBYTES]) {
    uint8_t entropy[HQC_ENC_ENTROPY_BYTES];
    hqc_getrandom(entropy, sizeof entropy);
    int rc = hqc_kem_enc_derand_wrap(ct, ss, pk, entropy);
    memset_zero(entropy, sizeof entropy);
    return rc;
}

int hqc_kem_dec_wrap(uint8_t ss[CRYPTO_BYTES],
                     const uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     const uint8_t sk[CRYPTO_SECRETKEYBYTES]) {
    return hqc_kem_decaps(ss, sk, ct) == 0 ? 0 : -1;
}
