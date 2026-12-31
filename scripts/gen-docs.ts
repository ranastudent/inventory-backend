import { writeFileSync } from "node:fs";
import { renderMarkdown } from "../src/meta/markdown";

writeFileSync("docs/API.md", renderMarkdown());
console.log("docs/API.md written");
