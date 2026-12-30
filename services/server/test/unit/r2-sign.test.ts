// AWS Signature Version 4, as R2's S3 API checks it on the server's own
// delete: the published AWS example.

import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizationHeaders } from "../../src/server/r2";

const AWS_EXAMPLE = {
  host: "examplebucket.s3.amazonaws.com",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  now: new Date(Date.UTC(2013, 4, 24, 0, 0, 0)),
};
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// "Authenticating Requests: Using the Authorization Header", the GET Object example.
test("an Authorization header matches the AWS example", () => {
  const h = authorizationHeaders({
    ...AWS_EXAMPLE,
    method: "GET",
    path: "/test.txt",
    headers: { range: "bytes=0-9" },
    payloadHash: EMPTY_SHA256,
  });
  assert.equal(h["x-amz-date"], "20130524T000000Z");
  assert.equal(h["x-amz-content-sha256"], EMPTY_SHA256);
  assert.equal(
    h.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});
