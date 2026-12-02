import {test} from "node:test";
import assert from "node:assert/strict";
import {tabular} from "../src/ui/tabular.mjs";

test("copied data preserves precision and gaps and quotes multiline cells",()=>{
  assert.equal(tabular([["a\tb",'c"\nd'],[-1.123456789,null],[" =1+1",false]]),
    '"a\tb"\t"c""\nd"\r\n-1.123456789\t\r\n\' =1+1\tfalse');
});
