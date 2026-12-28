import { expect, test } from 'claude-code/testing'

import { classify, compileRules } from './resources'

const rules = compileRules([])
const labels = (command: string) => classify(command, rules, { builds: true }).labels

const doc = (head: string, ...body: string[]) => [head, ...body, 'EOF'].join('\n')
const PY = "python -I - notes.md <<'EOF'"
const EDIT = ['import sys', 'p=sys.argv[1]; s=open(p).read(); m="## Tests"', 's=s.replace(m,"\\n- GPU: `cargo test -p <package> --test <gpu test> -- --ignored`"+m)', 'open(p,"w").write(s)']

test('mention: text that only names a test command takes no lease', () => {
  const rows = [
    doc(PY, ...EDIT),
    doc("python3 <<'EOF'", 'import re, pathlib', 'pathlib.Path("a").write_text("run cargo test and pytest")', '# cargo build'),
    doc("python - <<'EOF'", 'import subprocess', 'body = "run cargo test"', 'subprocess.run(["gh", "issue", "create", "--body", body])'),
    doc("python - <<'EOF'", 'import subprocess', 'subprocess.run(["git", "commit", "-m", "cargo test is flaky"], check=True)'),
    doc("node - <<'EOF'", "const fs = require('fs')", "fs.writeFileSync('a.md', 'cargo test')"),
    doc("gh issue create --title 'python: cargo test' --body-file - <<'EOF'", 'cargo test fails'),
    doc("gh issue edit 24 -F - <<'EOF'", 'cargo test'),
    doc("git commit -F - <<'EOF'", 'fix: cargo test'),
    'gh pr create --title "x" --body "cargo test passes"',
    `node -e 'const c = ["cargo test", "npm build or test"]; console.log(c.length)'`,
    `cat a.json | node -e 'const e = JSON.parse(require("fs").readFileSync(0)); console.log(e["cargo build"])' | head -5`,
    `python -c "print('cargo test')"`,
    'git commit -m "cargo test"',
    'gh pr create --body "$(cat <<\'EOF\'\nran `cargo test`\nEOF\n)"',
    'gh pr comment 3 --body "$(date): cargo test passed"',
    'echo now run cargo test',
    'echo cargo test && ls',
    'grep -rn hyperfine docs | head -5',
    'rg pytest; ls',
    'Write-Host cargo build next',
  ]
  for (const command of rows) expect(labels(command), command).toEqual([])
})

test('mention: what a shell or a started process runs still counts', () => {
  const rows = [
    doc('bash <<EOF', 'cargo test'),
    doc("cat <<'EOF' | sh", 'cargo test'),
    doc(PY, 'import subprocess', 'subprocess.run(["cargo", "test"])'),
    doc(PY, 'import subprocess', 'subprocess.run("cargo test --workspace", shell=True)'),
    doc(PY, 'import os', 'os.system("cargo test")'),
    doc(PY, 'import subprocess', 'subprocess.run(["bash", "-c", "cargo test"])'),
    // Cannot be told for certain: the whole program counts.
    doc(PY, 'import subprocess', 'c = "cargo test"', 'subprocess.run(c, shell=True)'),
    doc(PY, 'import subprocess as sp', 'sp.run(["ls"]); x = "cargo test"'),
    doc(PY, 'from buildtools import sh', 'sh("cargo test")'),
    doc(PY, 'import os', 'exec("os.system(\'cargo test\')")'),
    doc("node - <<'EOF'", "require('child_process').execSync('cargo test')"),
    doc("python runner.py <<'EOF'", 'cargo test'),
    doc("python - <<'EOF' | bash", 'print("cargo test")'),
    doc('cat > notes.md <<EOF', '$(cargo test)'),
    'echo cargo test | sh',
    `node -e 'require("child_process").execSync("cargo test")'`,
    `python -c "import os; os.system('cargo test')"`,
    `python -c 'print("cargo test")' | sh`,
    'node -e "console.log(`cargo test`)"',
    'echo cargo test > run.sh && sh run.sh',
    'echo $(cargo test)',
    'gh pr create --body "$(cargo test 2>&1 | tail -3)"',
    doc("gh issue create --body-file - <<'EOF'", 'see below') + '\ncargo test',
    'echo start; cargo test',
    'git commit -m "cargo test" && cargo test',
  ]
  for (const command of rows) expect(labels(command), command).toContain('cargo')
})

test('mention: a program that may run what it does not show counts whole', () => {
  const py = (...lines: string[]) => doc(PY, 'import subprocess, os', ...lines)
  const wraps = [['timeout', '9'], ['env'], ['sudo'], ['time'], ['uv', 'run'], ['wsl'], ['docker', 'run', 'img']]
  const rows = [
    ...wraps.map(w => py(`subprocess.run([${[...w, 'bash', '-c', 'cargo test'].map(x => `"${x}"`).join(',')}])`)),
    py('subprocess.run(["cargo test"],shell=True)'),
    py('subprocess.run(["bash"],input="cargo test",text=True)'),
    py('p=subprocess.Popen("sh",stdin=subprocess.PIPE)', 'p.stdin.write(b"cargo test")'),
    py('os.execvp("bash",["bash","-c","cargo test"])'),
    py('os.execlp("bash","bash","-c","cargo test")'),
    py('subprocess.run(["git","bisect","run","sh","-c","cargo test"])'),
    py('subprocess.run(["git","rebase","-x","cargo test"])'),
  ]
  for (const command of rows) expect(labels(command), command).toContain('cargo')
})

test('mention: a program whose output or file is run elsewhere, or that hands a command to rg, git or gh, counts whole', () => {
  const printed = 'print("cargo test")'
  const rows = [
    doc("python - <<'EOF'", 'open("r.py","w").write("import os; os.system(\'cargo test\')")') + '\npython r.py',
    `C="$(python - <<'EOF'\n${printed}\nEOF\n)"; $C`,
    `$(python - <<'EOF'\n${printed}\nEOF\n)`,
    doc("python - <<'EOF' | ssh h", printed),
    doc("python - <<'EOF' | wsl", printed),
    doc("python - <<'EOF' > r && /tmp/r", printed),
    doc(PY, 'import subprocess', 'subprocess.run(["rg","--pre","cargo test","x"])'),
    doc(PY, 'import subprocess', 'subprocess.run(["git","-c","core.pager=cargo test","log"])'),
    doc(PY, 'import subprocess', 'subprocess.run(["gh","alias","set","x","!cargo test"])'),
  ]
  for (const command of rows) expect(labels(command), command).toContain('cargo')
})

test('mention: a substitution with a quoted or case parenthesis, and text that is produced and then run, count', () => {
  const printed = 'print("cargo test")'
  const rows = [
    `out="$(sed 's/)//' f; cargo test 2>&1)"`,
    `out="$(grep -E '^[a-z]+\\)' f; cargo test --workspace)"`,
    'x="$(case $1 in a) cargo test;; esac)"',
    `eval "$(python - <<'EOF'\n${printed}\nEOF\n)"`,
    `bash <(python - <<'EOF'\n${printed}\nEOF\n)`,
    doc("python - <<'EOF' | while read c; do $c; done", printed),
    doc("python - <<'EOF' > run.sh && . ./run.sh", printed),
    doc("python - <<'EOF'", 'open("x.sh","w").write("cargo test")') + '\nbash x.sh',
    'echo cargo test | head -1 | env bash',
    'echo cargo test | sort | wsl bash',
    'echo cargo test | tail -1 | sudo -u me bash',
    'echo cargo test | head -1 > r.sh; ./r.sh',
  ]
  for (const command of rows) expect(labels(command), command).toContain('cargo')
})
