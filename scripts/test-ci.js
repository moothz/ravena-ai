require("../src/testing/guard-unit.js");

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const testingDir = path.join(__dirname, "..", "src", "testing");
const excluded = new Set(
	fs
		.readFileSync(path.join(testingDir, "ci-excluded.txt"), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
);

const files = fs
	.readdirSync(testingDir)
	.filter((name) => /^test_.*\.js$/.test(name) && !excluded.has(name))
	.sort()
	.map((name) => path.join("src", "testing", name));

const result = spawnSync(
	process.execPath,
	[
		"--require",
		"./src/testing/guard-unit.js",
		"--test",
		"--test-concurrency=1",
		"--test-timeout=120000",
		...files
	],
	{ stdio: "inherit", cwd: path.join(__dirname, "..") }
);
process.exit(result.status ?? 1);
