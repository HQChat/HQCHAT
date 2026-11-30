#ifndef HQC_WRAPPER_H
#define HQC_WRAPPER_H

#include <stdint.h>

#include "hqc-kem.h"    /* CRYPTO_PUBLICKEYBYTES / SECRETKEYBYTES / BYTES / CIPHERTEXTBYTES */
#include "parameters.h" /* SEED_BYTES, PARAM_K, SALT_BYTES */

/*
 * HQC-256 KEM wrappers (low_wrap.c), compiled with the upstream reference
 * (src/common, src/ref, fips202) by native/hqc/package.nix, build-apple.sh
 * and core/hqc-sys.
 *
 *   keypair     deterministic in the 32-byte seed; the secret key is the seed.
 *   enc_derand  encapsulate with caller-chosen entropy: m (32) then salt (16).
 *   enc         encapsulate with fresh OS entropy.
 *   dec         decapsulate (constant time, implicit rejection).
 *
 * Sizes (HQC-256): pk 7237, sk 32, ct 14421, shared secret 32.
 */

/** Entropy one encapsulation consumes: the message m, then the salt. */
#define HQC_ENC_ENTROPY_BYTES (PARAM_K + SALT_BYTES)

int hqc_kem_keypair_wrap(const uint8_t seed[SEED_BYTES],
                         uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                         uint8_t sk[CRYPTO_SECRETKEYBYTES]);
int hqc_kem_enc_derand_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                            uint8_t ss[CRYPTO_BYTES],
                            const uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                            const uint8_t entropy[HQC_ENC_ENTROPY_BYTES]);
int hqc_kem_enc_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     uint8_t ss[CRYPTO_BYTES],
                     const uint8_t pk[CRYPTO_PUBLICKEYBYTES]);
int hqc_kem_dec_wrap(uint8_t ss[CRYPTO_BYTES],
                     const uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     const uint8_t sk[CRYPTO_SECRETKEYBYTES]);

#endif /* HQC_WRAPPER_H */
