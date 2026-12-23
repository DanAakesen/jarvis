import test from "node:test";
import assert from "node:assert/strict";
import { useSoftwareVideoEncoder } from "../electron/video-encoding.mjs";

test("only Windows ARM64 switches outgoing video to software encoding", () => {
  for (const [platform, arch, expected] of [
    ["win32", "arm64", ["disable-accelerated-video-encode"]],
    ["win32", "x64", []],
    ["darwin", "arm64", []],
    ["linux", "arm64", []],
  ]) {
    const switches = [];
    useSoftwareVideoEncoder({ commandLine: { appendSwitch: value => switches.push(value) } }, platform, arch);
    assert.deepEqual(switches, expected);
  }
});
