/*
 * The Rust core's entry points into HQC, around low_wrap.c.
 *
 * The caller supplies each encapsulation's entropy (the Rust side draws it
 * from the OS with getrandom), so no platform depends on hqc_getrandom and
 * a fixed entropy gives a known-answer test. The reference code keeps no
 * global state, so calls may run concurrently.
 *
 * Every entry point overwrites the stack the HQC call used before
 * returning: the reference code leaves secret-dependent buffers there (the
 * keygen vectors, the re-encryption inside decapsulation), and Rust cannot
 * wipe memory it never owned.
 */

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "wrapper.h"
#include "crypto_memset.h"

/*
 * More than any HQC-256 call's stack: the deepest path, hqc_kem_decaps ->
 * hqc_pke_encrypt -> vect_mul, takes about 205 KiB at -O2 (clang
 * -fstack-usage: 36.6 + 43.5 + 129.8 KB); decapsulation's keygen,
 * hqc_pke_keygen -> vect_mul, about 195 KiB. The calls run one after the
 * other, so the peak stays near 256 KiB, within every thread stack the core
 * runs on (iOS secondary threads have 512 KiB).
 */
#define HQC_SYS_SCRUB_BYTES (256u * 1024u)

#if defined(_MSC_VER)
#define HQC_SYS_NOINLINE __declspec(noinline)
#else
#define HQC_SYS_NOINLINE __attribute__((noinline))
#endif

/*
 * Zeroes the stack below the caller's frame. Not inlined, so its frame
 * starts where the HQC call's did and covers what that call left behind;
 * memset_volatile is a volatile function pointer, so the stores stay.
 */
static HQC_SYS_NOINLINE void hqc_sys_scrub_stack(void) {
    uint8_t region[HQC_SYS_SCRUB_BYTES];
    memset_volatile(region, 0, sizeof region);
}

int hqc_sys_kem_keypair(const uint8_t *seed, uint8_t *pk, uint8_t *sk) {
    int rc = hqc_kem_keypair_wrap(seed, pk, sk);
    hqc_sys_scrub_stack();
    return rc;
}

int hqc_sys_kem_dec(uint8_t *ss, const uint8_t *ct, const uint8_t *sk) {
    int rc = hqc_kem_dec_wrap(ss, ct, sk);
    hqc_sys_scrub_stack();
    return rc;
}

int hqc_sys_kem_enc_derand(uint8_t *ct, uint8_t *ss, const uint8_t *pk,
                           const uint8_t *entropy) {
    int rc = hqc_kem_enc_derand_wrap(ct, ss, pk, entropy);
    hqc_sys_scrub_stack();
    return rc;
}

void hqc_sys_sizes(size_t out[5]) {
    out[0] = CRYPTO_PUBLICKEYBYTES;
    out[1] = CRYPTO_SECRETKEYBYTES;
    out[2] = CRYPTO_CIPHERTEXTBYTES;
    out[3] = CRYPTO_BYTES;
    out[4] = HQC_ENC_ENTROPY_BYTES;
}
