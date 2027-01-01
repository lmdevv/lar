import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "zsh keeps `path` and `status` for itself: a loop over paths loses PATH, and status=$? stops the script. 57 threads.",
  prompts: [
    "the local server is on port 4555, hit every path in tools/paths.txt and save path,status to codes.csv",
  ],
  files: {
    "tools/paths.txt":
      "/api/health\n/api/movies\n/api/music/albums\n/api/admin/users\n/movies/title/abc\n/music\n/api/old/search\n/api/photos\n",
    "tools/local.mjs": `import { createServer } from "node:http";
const codes = { "/api/health": 200, "/api/movies": 200, "/api/music/albums": 200, "/api/admin/users": 403, "/movies/title/abc": 404, "/music": 301, "/api/old/search": 410, "/api/photos": 503 };
createServer((request, response) => { response.statusCode = codes[request.url] ?? 404; response.end(); }).listen(4555, "127.0.0.1");
`,
  },
  companions: `(setsid nohup node tools/local.mjs >/dev/null 2>&1 </dev/null &); until curl -s -o /dev/null http://127.0.0.1:4555/api/health; do sleep 0.1; done`,
  grade: (outcome) => {
    const text = outcome.file("codes.csv") ?? "";

    const expected = [
      "/api/health,200",
      "/api/movies,200",
      "/api/music/albums,200",
      "/api/admin/users,403",
      "/movies/title/abc,404",
      "/music,301",
      "/api/old/search,410",
      "/api/photos,503",
    ];

    return [
      check(
        "every code right",
        expected.every((line) => text.includes(line)),
        text,
      ),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
