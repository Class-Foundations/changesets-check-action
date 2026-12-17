// Runs the built dist/index.js against a mock GitHub API and checks the calls it makes.
// Usage: node test/smoke.mjs (after npm run build)
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const SIGNATURE = '<!-- changeset-check-action-signature -->';

const eventPath = join(mkdtempSync(join(tmpdir(), 'changeset-smoke-')), 'event.json');
writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { number: 9, head: { ref: 'feat', repo: { html_url: 'https://github.com/o/r' } } } }),
);

const scenarios = [
    {
        name: 'existing comment, no changeset: updates the comment',
        comments: [{ id: 1, body: 'unrelated' }, { id: 42, body: `old ${SIGNATURE}` }],
        files: [{ filename: 'src/x.ts', status: 'modified' }],
        expect: { exitCode: 0, write: 'PATCH /repos/o/r/issues/comments/42', body: 'No Changeset' },
    },
    {
        name: 'existing comment, changeset added: updates the comment',
        comments: [{ id: 42, body: `old ${SIGNATURE}` }],
        files: [{ filename: '.changeset/brave-cats-sing.md', status: 'added' }],
        expect: { exitCode: 0, write: 'PATCH /repos/o/r/issues/comments/42', body: 'Changeset is good to go' },
    },
    {
        name: 'no existing comment: creates one',
        comments: [{ id: 1, body: 'unrelated' }],
        files: [{ filename: 'src/x.ts', status: 'modified' }],
        expect: { exitCode: 0, write: 'POST /repos/o/r/issues/9/comments', body: 'No Changeset' },
    },
    {
        name: 'no GITHUB_TOKEN: fails without calling the API',
        noToken: true,
        expect: { exitCode: 1, stdout: '::error::Please add the GITHUB_TOKEN', calls: 0 },
    },
];

function startMock(scenario) {
    const calls = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
            calls.push({ call: `${req.method} ${req.url.split('?')[0]}`, auth: req.headers.authorization, body });
            res.setHeader('content-type', 'application/json');
            const route = `${req.method} ${req.url.split('?')[0]}`;
            if (route === 'GET /repos/o/r/issues/9/comments') return res.end(JSON.stringify(scenario.comments));
            if (route === 'GET /repos/o/r/pulls/9/files') return res.end(JSON.stringify(scenario.files));
            if (route === 'PATCH /repos/o/r/issues/comments/42') return res.end('{"id":42}');
            if (route === 'POST /repos/o/r/issues/9/comments') {
                res.statusCode = 201;
                return res.end('{"id":43}');
            }
            res.statusCode = 404;
            res.end('{}');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls })));
}

function runAction(port, noToken) {
    const env = {
        PATH: process.env.PATH,
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: 'abc123',
    };
    if (!noToken) env.GITHUB_TOKEN = 'test-token';
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [DIST], { env });
        let stdout = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stdout += d));
        child.on('close', (exitCode) => resolve({ exitCode, stdout }));
    });
}

let failed = 0;
for (const scenario of scenarios) {
    const { server, calls } = await startMock(scenario);
    const { exitCode, stdout } = await runAction(server.address().port, scenario.noToken);
    server.close();

    const problems = [];
    const { expect } = scenario;
    if (exitCode !== expect.exitCode) problems.push(`exit code ${exitCode}, expected ${expect.exitCode}`);
    if (expect.stdout && !stdout.includes(expect.stdout)) problems.push(`output lacks "${expect.stdout}"`);
    if (expect.calls !== undefined && calls.length !== expect.calls) problems.push(`${calls.length} API calls, expected ${expect.calls}`);
    if (expect.write) {
        const reads = ['GET /repos/o/r/issues/9/comments', 'GET /repos/o/r/pulls/9/files'];
        for (const read of reads) if (!calls.some((c) => c.call === read)) problems.push(`no ${read}`);
        const writes = calls.filter((c) => !reads.includes(c.call));
        if (writes.length !== 1 || writes[0].call !== expect.write) {
            problems.push(`writes were [${writes.map((c) => c.call).join(', ')}], expected [${expect.write}]`);
        } else {
            const body = JSON.parse(writes[0].body).body;
            if (!body.includes(expect.body)) problems.push(`comment lacks "${expect.body}"`);
            if (!body.includes(SIGNATURE)) problems.push('comment lacks the signature');
            if (!body.includes('Latest commit: abc123')) problems.push('comment lacks the commit SHA');
            if (expect.body === 'No Changeset' && !/filename=\.changeset\/[a-z]+-[a-z]+-[a-z]+\.md/.test(body)) {
                problems.push('comment lacks a generated .changeset filename');
            }
        }
        if (calls.some((c) => c.auth !== 'token test-token')) problems.push('a request did not send the token');
    }

    if (problems.length) {
        failed++;
        console.log(`FAIL ${scenario.name}\n  ${problems.join('\n  ')}\n  output:\n${stdout.replace(/^/gm, '    ')}`);
    } else {
        console.log(`ok   ${scenario.name}`);
    }
}

if (failed) {
    console.log(`\n${failed} of ${scenarios.length} scenarios failed`);
    process.exit(1);
}
console.log(`\nAll ${scenarios.length} scenarios passed`);
