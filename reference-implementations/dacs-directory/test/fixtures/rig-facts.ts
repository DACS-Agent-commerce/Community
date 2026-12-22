/** Public facts of the fixture rig. This module imports nothing, so a test can load it before it mocks the profile. */
export const rigFacts = {
  rpc: "http://127.0.0.1:64202",
  pinVersion: `rig/${"1".repeat(64)}`,
  chainIdentity: "2".repeat(64),
};
