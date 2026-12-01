const fs = require("fs").promises;
const path = require("path");
const Logger = require("./Logger");

const logger = new Logger("texto-file");
const warned = new Set();

async function readTexto(dir, name, fallbackText = "") {
	for (const file of [`${name}.txt`, `${name}.example.txt`]) {
		try {
			const content = await fs.readFile(path.join(dir, file), "utf8");
			if (file !== `${name}.txt` && !warned.has(name)) {
				warned.add(name);
				logger.warn(`${name}.txt não existe em ${dir}, usando ${file}`);
			}
			return content;
		} catch (err) {
			if (err.code !== "ENOENT") throw err;
		}
	}
	if (!warned.has(name)) {
		warned.add(name);
		logger.warn(`${name}.txt e ${name}.example.txt não existem em ${dir}, usando texto padrão`);
	}
	return fallbackText;
}

module.exports = { readTexto };
