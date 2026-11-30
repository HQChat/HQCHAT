/*
 * Replays upstream's own HQC-5 known answers (upstream/kats/PQCkemKAT_32.rsp,
 * the first ten of kats/ref/hqc-5/PQCkemKAT_32.rsp) through the wrapper:
 *
 *   keypair(sk) must give pk and sk back (the secret key is the seed), and
 *   dec(ct, sk) must give ss. Decapsulation re-encrypts and compares, so a
 *   wrong encryption would show as the implicit-rejection secret instead.
 *
 * Run by the Nix package's check phase: kat <rsp file>.
 */
#include <stdio.h>
#include <string.h>
#include "public_wrapper.h"

static int hex(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

/* Reads "<name> = <hex>" into out, which must be exactly len bytes long. */
static int field(const char *line, const char *name, uint8_t *out, size_t len) {
    size_t n = strlen(name);
    if (strncmp(line, name, n) != 0 || strncmp(line + n, " = ", 3) != 0) return 0;
    const char *p = line + n + 3;
    for (size_t i = 0; i < len; i++) {
        int hi = hex(p[2 * i]), lo = hex(p[2 * i + 1]);
        if (hi < 0 || lo < 0) return -1;
        out[i] = (uint8_t)(hi << 4 | lo);
    }
    return hex(p[2 * len]) < 0 ? 1 : -1;
}

int main(int argc, char **argv) {
    static char line[2 * CRYPTO_CIPHERTEXTBYTES + 64];
    static uint8_t pk[CRYPTO_PUBLICKEYBYTES], sk[CRYPTO_SECRETKEYBYTES];
    static uint8_t ct[CRYPTO_CIPHERTEXTBYTES], ss[CRYPTO_BYTES];
    static uint8_t pk2[CRYPTO_PUBLICKEYBYTES], sk2[CRYPTO_SECRETKEYBYTES], ss2[CRYPTO_BYTES];
    int have = 0, checked = 0, failures = 0;

    FILE *f = argc == 2 ? fopen(argv[1], "r") : NULL;
    if (f == NULL) {
        fprintf(stderr, "usage: kat <PQCkemKAT_32.rsp>\n");
        return 2;
    }
    while (fgets(line, sizeof line, f) != NULL) {
        int r;
        if ((r = field(line, "pk", pk, sizeof pk)) != 0) have |= r > 0 ? 1 : 16;
        else if ((r = field(line, "sk", sk, sizeof sk)) != 0) have |= r > 0 ? 2 : 16;
        else if ((r = field(line, "ct", ct, sizeof ct)) != 0) have |= r > 0 ? 4 : 16;
        else if ((r = field(line, "ss", ss, sizeof ss)) != 0) have |= r > 0 ? 8 : 16;
        if (have & 16) {
            fprintf(stderr, "malformed line in %s\n", argv[1]);
            return 2;
        }
        if (have != 15) continue;
        have = 0;
        int ok = hqc_kem_keypair_wrap(sk, pk2, sk2) == 0 &&
                 memcmp(pk, pk2, sizeof pk) == 0 && memcmp(sk, sk2, sizeof sk) == 0 &&
                 hqc_kem_dec_wrap(ss2, ct, sk) == 0 && memcmp(ss, ss2, sizeof ss) == 0;
        printf(ok ? "  ok   known answer %d\n" : "  FAIL known answer %d\n", checked);
        if (!ok) failures++;
        checked++;
    }
    fclose(f);
    if (checked != 10) {
        fprintf(stderr, "expected 10 known answers, read %d\n", checked);
        return 1;
    }
    return failures == 0 ? 0 : 1;
}
