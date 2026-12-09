#ifndef HQC_WRAPPERS_H
#define HQC_WRAPPERS_H

#include <stdint.h>

/*
 * The standalone library's public header (libhqc_wrap, native/hqc/package.nix):
 * self-contained, so it repeats the HQC-256 sizes that src/wrapper.h takes
 * from upstream. Keep the two in sync.
 *
 * IND-CCA2 KEM (HQC v5.1): a 32-byte shared secret that callers stretch with
 * HKDF. Every function returns 0 on success.
 */

/* HQC-256 sizes. */
#define CRYPTO_SECRETKEYBYTES  32     /* the decapsulation key is the KEM seed */
#define CRYPTO_PUBLICKEYBYTES  7237
#define CRYPTO_BYTES           32     /* shared-secret length */
#define CRYPTO_CIPHERTEXTBYTES 14421  /* KEM ciphertext length */

#define SEED_BYTES             32     /* keypair seed */
#define HQC_ENC_ENTROPY_BYTES  48     /* m (32) then salt (16) */

/* Deterministic in the seed; the secret key equals the seed. */
int hqc_kem_keypair_wrap(const uint8_t seed[SEED_BYTES],
                         uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                         uint8_t sk[CRYPTO_SECRETKEYBYTES]);

/* Encapsulates with caller-chosen entropy: for known-answer tests only, since
   reused entropy gives the shared secret away. */
int hqc_kem_enc_derand_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                            uint8_t ss[CRYPTO_BYTES],
                            const uint8_t pk[CRYPTO_PUBLICKEYBYTES],
                            const uint8_t entropy[HQC_ENC_ENTROPY_BYTES]);

/* Encapsulates with fresh OS entropy. */
int hqc_kem_enc_wrap(uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     uint8_t ss[CRYPTO_BYTES],
                     const uint8_t pk[CRYPTO_PUBLICKEYBYTES]);

/* Constant time; a forged ciphertext yields a pseudo-random secret and 0. */
int hqc_kem_dec_wrap(uint8_t ss[CRYPTO_BYTES],
                     const uint8_t ct[CRYPTO_CIPHERTEXTBYTES],
                     const uint8_t sk[CRYPTO_SECRETKEYBYTES]);

#endif
