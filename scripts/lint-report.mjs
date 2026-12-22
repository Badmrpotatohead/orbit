/**
 * Report-only ESLint runner over src/ and electron/.
 *
 *   npm run lint                # print per-rule counts, compare to the baseline
 *   npm run lint -- --write     # rewrite lint-baseline.json from this run
 *   npm run lint -- --details   # also print the worst offending files per rule
 *
 * Always exits 0. The rules in eslint.config.mjs are declared at "error"
 * severity so they are ready to gate on, but this entry point never fails a
 * build — that is what makes it safe to land the baseline before enforcement.
 * A node wrapper rather than `eslint ... || true` because the shell trick is
 * not portable to the Windows dev machines.
 */
import fs from 'node:fs';
import { ESLint } from 'eslint';

const TARGETS = ['src', 'electron'];
const BASELINE = 'lint-baseline.json';

const args = process.argv.slice(2);
const write = args.includes('--write');
const details = args.includes('--details');

const eslint = new ESLint({ errorOnUnmatchedPattern: false });
const results = await eslint.lintFiles(TARGETS);

const counts = {};
const byRuleFile = new Map();
let filesWithFindings = 0;

for (const result of results) {
    if (result.messages.length) filesWithFindings += 1;
    for (const message of result.messages) {
        // A fatal parse error arrives with ruleId === null; surface it rather
        // than folding it into a rule bucket, since it means a file went unlinted.
        const rule = message.ruleId ?? (message.fatal ? 'fatal-parse-error' : 'unknown');
        counts[rule] = (counts[rule] ?? 0) + 1;
        if (!byRuleFile.has(rule)) byRuleFile.set(rule, new Map());
        const files = byRuleFile.get(rule);
        files.set(result.filePath, (files.get(result.filePath) ?? 0) + 1);
    }
}

const ordered = Object.keys(counts).sort();
const total = ordered.reduce((sum, rule) => sum + counts[rule], 0);

const fatal = results.flatMap((r) =>
    r.messages.filter((m) => m.fatal).map((m) => `${r.filePath}: ${m.message}`),
);

console.log(`ESLint (report-only) — ${TARGETS.join(', ')}`);
console.log(`${results.length} files linted, ${filesWithFindings} with findings\n`);
const width = Math.max(0, ...ordered.map((rule) => rule.length));
for (const rule of ordered) {
    console.log(`  ${rule.padEnd(width)}  ${String(counts[rule]).padStart(6)}`);
}
console.log(`  ${'TOTAL'.padEnd(width)}  ${String(total).padStart(6)}`);

if (fatal.length) {
    console.log(`\n${fatal.length} file(s) failed to parse and were NOT linted:`);
    for (const line of fatal.slice(0, 20)) console.log(`  ${line}`);
}

if (details) {
    for (const rule of ordered) {
        const top = [...byRuleFile.get(rule)].sort((a, b) => b[1] - a[1]).slice(0, 5);
        console.log(`\n${rule}`);
        for (const [file, count] of top) {
            console.log(`  ${String(count).padStart(5)}  ${file.replace(`${process.cwd()}/`, '')}`);
        }
    }
}

const payload = {
    _readme:
        'Baseline violation counts for the scope rules in eslint.config.mjs. Counts only — ' +
        'the point is the delta, not the listing. Regenerate with `npm run lint -- --write` ' +
        'only when the baseline is deliberately being moved.',
    targets: TARGETS,
    filesLinted: results.length,
    counts,
    total,
};
const serialized = `${JSON.stringify(payload, null, 4)}\n`;

if (write) {
    fs.writeFileSync(BASELINE, serialized);
    console.log(`\nWrote ${BASELINE}`);
} else if (fs.existsSync(BASELINE)) {
    const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
    const rules = [...new Set([...Object.keys(baseline.counts ?? {}), ...ordered])].sort();
    const drift = rules
        .map((rule) => [rule, (counts[rule] ?? 0) - (baseline.counts?.[rule] ?? 0)])
        .filter(([, delta]) => delta !== 0);
    if (drift.length) {
        console.log(`\nDelta vs ${BASELINE}:`);
        for (const [rule, delta] of drift) {
            console.log(`  ${rule}: ${delta > 0 ? '+' : ''}${delta}`);
        }
    } else {
        console.log(`\nMatches ${BASELINE}.`);
    }
} else {
    console.log(`\nNo ${BASELINE} yet — run \`npm run lint -- --write\` to record one.`);
}

process.exit(0);
