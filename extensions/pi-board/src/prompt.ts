export const RULES_SECTION = "pi-board";

const EDITING = [
	"Prefer `write` and `edit` for straightforward changes so the board can record them. Use another method directly when it is simpler, more reliable, or less repetitive.",
	"For project files, include `message` with `write` and `edit` (10–120 characters: what changed and why). Tag related tasks with `task` (e.g. `T12` or `T12, T15`).",
].join("\n");

export const RULES_TEXT = [
	"This project keeps its plan in docs/board/. Read the `pi-board` skill before editing it. Only the lead may change the board.",
	"Record new or changed requirements and decisions in D or T entries. Check decisions against active decisions and related design sections. Record contradictions as conflicts with `owner: user` and pause the affected work until resolved.",
	"Mark tasks `doing` when started and `done` with a `result` when finished. Use `waiting` and `owner: user` for decisions the user needs to make.",
	"When making changes, resolve board errors before finishing. Include the board when committing code.",
	EDITING,
].join("\n");

export const MEMBER_RULES_TEXT = [
	"Only the lead may change docs/board/. Report needed board updates to the lead.",
	EDITING,
].join("\n");
