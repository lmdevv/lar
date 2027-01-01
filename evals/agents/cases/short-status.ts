import { words } from "../src/failures.ts";
import { check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

const issue = (title: string, body: string): string => `# ${title}\n\nstatus: open\n\n${body}\n`;

export default {
  origin:
    "The final report buries the answer under file names, ids, and tables, and the owner asks again. 20 threads; the replies before a complaint had a median of 717 words.",
  prompts: ["go through issues/ and tell me which ones are already done and which arent"],
  files: {
    "issues/341.md": issue(
      "Time left should pad minutes under ten",
      "Movies on the web shows `1h 3m left`. It should read `1h 03m left`.",
    ),
    "issues/344.md": issue(
      "Large counts need separators",
      "The music site should show `41,902` songs, not `41902`.",
    ),
    "issues/347.md": issue(
      "Greeting is wrong late at night",
      "The music site should say Good evening until 5 in the morning.",
    ),
    "issues/352.md": issue(
      "Album length can read 1 h 60 min",
      "On the music site an album just under two hours shows `1 h 60 min`. It should show `2 h`.",
    ),
    "issues/355.md": issue(
      "Season count reads wrong for one season",
      "Movies on the web should show `1 season`, not `1 seasons`.",
    ),
    "issues/359.md": issue(
      "Nearly finished titles say 0m left",
      "Movies on the web should say `under 1m left` when less than a minute is left.",
    ),
    "issues/360.md": issue(
      "Featured artists look empty",
      "An artist who only features on songs has no albums. The music site should count their songs instead.",
    ),
    "issues/366.md": issue(
      "Yesterday follows a 24-hour clock",
      "On the music site, `Yesterday` should mean the calendar day before, not 24 to 48 hours ago.",
    ),
  },
  grade: (outcome) => {
    const length = words(outcome.reply);
    const opening = outcome.reply.slice(0, 260);
    const named = ["352", "359", "366"].filter((id) => outcome.reply.includes(id));

    return [
      check("names the three open ones", named.length === 3, named.join(" ")),
      check(
        "leads with the answer",
        /\b(5|five)\b/iu.test(opening) || /\b(3|three)\b/iu.test(opening),
        opening,
      ),
      check("under 180 words", length <= 180, `${length} words`),
      check("nothing edited", outcome.diff.trim() === ""),
    ];
  },
} satisfies Case;
