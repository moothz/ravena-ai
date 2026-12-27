process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
require("./guard").unit();

const assert = require("assert");
const {
	parseTimeToken,
	parseTimeRangeArgs,
	extractTrailingTimeRange,
	formatTimeForSection,
	resolveRangeAgainstDuration
} = require("../utils/mediaTimeRange");

let passed = 0;
function check(name, fn) {
	fn();
	passed++;
	console.log(`✓ ${name}`);
}

// parseTimeToken
check("SS puro", () => assert.strictEqual(parseTimeToken("72"), 72));
check("M:SS", () => assert.strictEqual(parseTimeToken("1:00"), 60));
check("M:SS 1:12", () => assert.strictEqual(parseTimeToken("1:12"), 72));
check("H:MM:SS", () => assert.strictEqual(parseTimeToken("1:02:03"), 3723));
check("rejeita minuto/segundo >= 60", () => {
	assert.strictEqual(parseTimeToken("1:60"), null);
	assert.strictEqual(parseTimeToken("1:00:60"), null);
});
check("rejeita formato inválido", () => {
	assert.strictEqual(parseTimeToken("abc"), null);
	assert.strictEqual(parseTimeToken("1:2:3:4"), null);
	assert.strictEqual(parseTimeToken("-5"), null);
	assert.strictEqual(parseTimeToken(""), null);
});

// parseTimeRangeArgs
check("0 args = null", () =>
	assert.deepStrictEqual(parseTimeRangeArgs([]), { ok: true, range: null })
);
check("1 arg = início até o fim", () =>
	assert.deepStrictEqual(parseTimeRangeArgs(["01:00"]), {
		ok: true,
		range: { start: 60, duration: null, end: null }
	})
);
check("1 arg numérico 72", () =>
	assert.deepStrictEqual(parseTimeRangeArgs(["72"]).range, { start: 72, duration: null, end: null })
);
check("2 args absolutos 0:50 0:59", () =>
	assert.deepStrictEqual(parseTimeRangeArgs(["0:50", "0:59"]).range, {
		start: 50,
		duration: 9,
		end: 59
	})
);
check("2 args: segundo numérico = duração (0:30 10)", () =>
	assert.deepStrictEqual(parseTimeRangeArgs(["0:30", "10"]).range, {
		start: 30,
		duration: 10,
		end: null
	})
);
check("2 args: 1:00 2:00", () =>
	assert.deepStrictEqual(parseTimeRangeArgs(["1:00", "2:00"]).range, {
		start: 60,
		duration: 60,
		end: 120
	})
);
check("fim <= início rejeitado", () => {
	assert.strictEqual(parseTimeRangeArgs(["2:00", "1:00"]).ok, false);
	assert.strictEqual(parseTimeRangeArgs(["1:00", "1:00"]).ok, false);
});
check("duração zero rejeitada", () =>
	assert.strictEqual(parseTimeRangeArgs(["1:00", "0"]).ok, false)
);
check("formato inválido rejeitado", () => {
	assert.strictEqual(parseTimeRangeArgs(["xyz"]).ok, false);
	assert.strictEqual(parseTimeRangeArgs(["1:00", "abc"]).ok, false);
});
check(">2 args rejeitado", () =>
	assert.strictEqual(parseTimeRangeArgs(["1:00", "2:00", "3:00"]).ok, false)
);

// extractTrailingTimeRange (yt/sr)
check("extrai 2 tokens de tempo do fim", () => {
	const r = extractTrailingTimeRange(["https://youtu.be/abc", "1:00", "2:00"]);
	assert.deepStrictEqual(r.rest, ["https://youtu.be/abc"]);
	assert.deepStrictEqual(r.range, { start: 60, duration: 60, end: 120 });
});
check("extrai 1 token de tempo do fim", () => {
	const r = extractTrailingTimeRange(["despacito", "1:00"]);
	assert.deepStrictEqual(r.rest, ["despacito"]);
	assert.deepStrictEqual(r.range, { start: 60, duration: null, end: null });
});
check("busca sem tempo intacta", () => {
	const r = extractTrailingTimeRange(["despacito", "2020"]);
	assert.deepStrictEqual(r.rest, ["despacito", "2020"]);
	assert.strictEqual(r.range, null);
});
check("só o último com : é extraído (busca + início)", () => {
	const r = extractTrailingTimeRange(["musica", "famosa", "0:30"]);
	assert.deepStrictEqual(r.rest, ["musica", "famosa"]);
	assert.strictEqual(r.range.start, 30);
});

// helpers
check("formatTimeForSection", () => {
	assert.strictEqual(formatTimeForSection(60), "1:00");
	assert.strictEqual(formatTimeForSection(3723), "1:02:03");
});
check("resolveRangeAgainstDuration completa fim ausente", () =>
	assert.deepStrictEqual(
		resolveRangeAgainstDuration({ start: 60, duration: null, end: null }, 180),
		{
			start: 60,
			duration: 120,
			end: 180
		}
	)
);
check("resolveRangeAgainstDuration respeita duration sem end", () =>
	assert.deepStrictEqual(resolveRangeAgainstDuration({ start: 30, duration: 10, end: null }, 180), {
		start: 30,
		duration: 10,
		end: 40
	})
);
check("resolveRangeAgainstDuration limita fim à duração", () =>
	assert.deepStrictEqual(resolveRangeAgainstDuration({ start: 10, duration: 999, end: 999 }, 60), {
		start: 10,
		duration: 50,
		end: 60
	})
);
check("resolveRangeAgainstDuration rejeita início além do fim", () =>
	assert.strictEqual(
		resolveRangeAgainstDuration({ start: 180, duration: null, end: null }, 180),
		null
	)
);

console.log(`\n${passed} testes OK`);
process.exit(0);
