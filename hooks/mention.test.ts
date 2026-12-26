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
    'echo cargo test > run.sh && sh run.sh',
    'echo $(cargo test)',
    'gh pr create --body "$(cargo test 2>&1 | tail -3)"',
    doc("gh issue create --body-file - <<'EOF'", 'see below') + '\ncargo test',
    'echo start; cargo test',
    'git commit -m "cargo test" && cargo test',
  ]
  for (const command of rows) expect(labels(command), command).toContain('cargo')
})
