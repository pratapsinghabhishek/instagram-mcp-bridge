import test from "node:test";
import assert from "node:assert/strict";
import { signRequest } from "../src/sigv4.js";

// Official AWS SigV4 test vector — the IAM ListUsers example from the AWS
// docs ("Calculate the Signature"): content-type IS signed,
// x-amz-content-sha256 is NOT part of this (IAM) example, and the signature
// is 5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7.
// If this fails, S3 uploads are broken.
test("sigv4 matches the AWS documented test vector", () => {
  const out = signRequest({
    method: "GET",
    url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    accessKey: "AKIDEXAMPLE",
    secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    service: "iam",
    now: new Date("2015-08-30T12:36:00Z"),
  });
  assert.equal(
    out.Authorization,
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
  );
  assert.equal(out["X-Amz-Date"], "20150830T123600Z");
});

test("sigv4 is deterministic for the same input", () => {
  const opts = {
    method: "PUT",
    url: "https://example.r2.cloudflarestorage.com/bucket/abc.mp4",
    headers: { "content-type": "video/mp4" },
    body: Buffer.from("hello"),
    accessKey: "AKID",
    secretKey: "SECRET",
    region: "auto",
    now: new Date("2026-12-03T00:00:00Z"),
  };
  assert.equal(signRequest(opts).Authorization, signRequest(opts).Authorization);
});
