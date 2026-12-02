import { createFakeGitHubServer } from "../../test/helpers/fake-github.mjs";

/**
 * In-process fake GitHub relay for the platform e2e run.
 *
 * Wraps the exact same in-memory fake GitHub REST server the offline suite
 * uses (test/helpers/fake-github.mjs), seeded with one private and EMPTY
 * relay repository so the plugin's real relay store exercises its full
 * production path against it: empty-repo detection, Contents API default
 * branch bootstrap, atomic Git Data commits, and CAS ref updates — with zero
 * real GitHub calls and zero network beyond 127.0.0.1.
 */

export const E2E_RELAY_REPO = "e2e/usage-relay";
export const E2E_RELAY_TOKEN = "github_pat_e2e_relay_token_0001";

export function startFakeRelay({ port = 8090, host = "127.0.0.1" } = {}) {
  const fake = createFakeGitHubServer({
    repos: {
      [E2E_RELAY_REPO]: {
        private: true,
        empty: true,
        defaultBranch: "main",
      },
    },
    expectedToken: E2E_RELAY_TOKEN,
  });
  return new Promise((resolve) => {
    fake.server.listen(port, host, () => {
      resolve({
        ...fake,
        baseUrl: `http://${host}:${port}`,
        /** Inspectable committed repo files (repo path -> { text, sha, etag }). */
        files() {
          const state = fake.repoStates.get(E2E_RELAY_REPO);
          if (!state) {
            throw new Error(`fake relay repo missing: ${E2E_RELAY_REPO}`);
          }
          return state.files;
        },
      });
    });
  });
}
