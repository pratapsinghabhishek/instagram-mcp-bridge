import test from "node:test"; import assert from "node:assert";
import { sanitizeForOutput, redactSecretsInString } from "../dist/sanitize.js";
const TOK="EAABsecretTOKEN123";
test("paging + access_token stripped recursively",()=>{
 const inp={data:[{id:1,paging:{next:`https://graph.facebook.com/v21/x?access_token=${TOK}`}}],paging:{next:`https://g/?access_token=${TOK}`},access_token:TOK,nested:{ig_access_token:TOK,url:`https://g/?access_token=${TOK}&limit=5`,keep:"yes"}};
 const out=JSON.stringify(sanitizeForOutput(inp));
 assert.ok(!out.includes(TOK),out); assert.ok(!out.includes("paging")); assert.ok(out.includes("keep"));
});
test("error strings redacted",()=>{assert.ok(!redactSecretsInString(`fail access_token=${TOK}&x=1 {"access_token":"${TOK}"}`).includes(TOK));});
