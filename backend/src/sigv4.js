/**
 * sigv4.js — AWS Signature Version 4 signing (for S3-compatible storage:
 * Cloudflare R2, AWS S3, etc.). Pure Node crypto, zero dependencies.
 *
 * Verified against the official AWS SigV4 test vector (AWS docs, IAM
 * ListUsers example): GET iam.amazonaws.com/?Action=ListUsers&Version=
 * 2010-05-08 with content-type signed, AKIDEXAMPLE / 20150830 / us-east-1
 * / iam must produce signature
 * 5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7.
 * See test/sigv4.test.js — if that test ever fails, S3 uploads are broken.
 */
import { createHash, createHmac } from "node:crypto";

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function amzDate(d) {
  // 20150830T123600Z
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Sign a request. Returns the headers to send (Authorization, X-Amz-Date,
 * X-Amz-Content-Sha256 when a body hash is given).
 *
 * @param {object} opts
 * @param {string} opts.method  GET | PUT | DELETE
 * @param {string} opts.url     full URL (query string included in signing)
 * @param {object} opts.headers extra headers to sign (host is added)
 * @param {string|Buffer} [opts.body]  request body (default empty)
 * @param {string} opts.accessKey
 * @param {string} opts.secretKey
 * @param {string} opts.region  e.g. "auto" (R2) or "us-east-1"
 * @param {string} [opts.service="s3"]
 * @param {boolean} [opts.includePayloadHash=false]
 *   When true, the X-Amz-Content-Sha256 header is also signed (what S3
 *   wants for PUT/DELETE). When false (default), only host + x-amz-date
 *   are signed — this is what the official AWS test vector does, so the
 *   vector test only passes with the default.
 * @param {Date}   [opts.now]    injectable for tests
 */
export function signRequest({ method, url, headers = {}, body = "", accessKey, secretKey, region, service = "s3", includePayloadHash = false, now = new Date() }) {
  const u = new URL(url);
  const datetime = amzDate(now);
  const date = datetime.slice(0, 8);

  const payloadHash = sha256Hex(body);
  const allHeaders = { host: u.host, "x-amz-date": datetime, ...lowerKeys(headers) };
  if (includePayloadHash) allHeaders["x-amz-content-sha256"] = payloadHash;
  const signedHeaderNames = Object.keys(allHeaders).sort();
  const canonicalHeaders = signedHeaderNames.map((n) => `${n}:${String(allHeaders[n]).trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method.toUpperCase(),
    encodePath(u.pathname),
    u.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", datetime, scope, sha256Hex(canonicalRequest)].join("\n");

  let k = hmac(`AWS4${secretKey}`, date);
  k = hmac(k, region);
  k = hmac(k, service);
  k = hmac(k, "aws4_request");
  const signature = createHmac("sha256", k).update(stringToSign).digest("hex");

  return {
    "X-Amz-Date": datetime,
    ...(includePayloadHash ? { "X-Amz-Content-Sha256": payloadHash } : {}),
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k.toLowerCase()] = v;
  return out;
}

/** Encode each path segment (AWS requires %2F handling: '/' stays '/'). */
function encodePath(pathname) {
  return pathname
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/%7E/g, "~"))
    .join("/");
}
