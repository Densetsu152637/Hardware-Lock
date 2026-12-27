import { expect, test } from 'claude-code/testing'

import { classify, compileRules, isDetached } from './resources'

// Text the shell hands over as data never decides the class; what it runs still does.

const rules = compileRules([])
type Shell = 'Bash' | 'PowerShell'
const labels = (command: string, shell: Shell) => classify(command, rules, { builds: true, shell }).labels
const lines = (...l: string[]) => l.join('\n')
// The text a pull request or a commit might carry: it names builds, tests and benchmarks.
const WORDS = "N-TEXT's cargo test, clippy and fmt passed; cargo bench next"

/** Data only: no lease. One test per form, so that each failure names its form. */
const DATA: Record<Shell, Record<string, string>> = {
  Bash: {
    'single quotes with the close-escape-reopen idiom': "echo x --body 'N-TEXT'\\''s cargo test passed'",
    'two such escapes': "x --body 'it'\\''s here; cargo test, that'\\''s all'",
    'line breaks in single quotes': lines("x --body 'first", 'cargo test', "last'"),
    'back-quoted words in single quotes': "x --body 'ran `cargo test` today'",
    'a pull request with all of these': lines("gh pr create -R o/r --base b --head h --title 't: done' --body '## Scope", "N-TEXT'\\''s cargo test, clippy and `cargo bench` passed.", "'"),
    'an escaped quote outside quotes': "echo it\\'s; x --body 'cargo test'",
    'an escaped double quote outside quotes': 'x \\"; y --body "cargo test"',
    'double quotes with escapes': 'x --body "say \\"cargo test\\" and \\`cargo bench\\` \\$(cargo build)"',
    "an ANSI-C string": "x --body $'it\\'s\\ncargo test\\n'",
    'a comment': 'ls # cargo test',
    'a comment with an apostrophe': lines("# don't run cargo test here", 'ls'),
    'a comment after a separator': "ls;# cargo bench isn't run",
    'a comment in a backtick substitution': 'x=`date # cargo test`',
    'a here-document for gh with an apostrophe': lines("gh pr comment 3 --body-file - <<'EOF'", "it's cargo test", 'EOF'),
    'a here-document with a backslash delimiter': lines('cat > n.md <<\\EOF', 'cargo test `cargo bench`', 'EOF'),
    'a here-document opener inside quotes': lines("x --body 'write <<EOF then", "cargo test'"),
    'a here-document after a quoted ) in a substitution in quotes': lines('x="$(tr -d ")" < f)"; cat > notes.md <<\'EOF\'', 'cargo build', 'EOF'),
    'a here-document after an echoed ) in quotes': lines('x="$(echo ")")"; gh pr create --body-file - <<\'EOF\'', 'cargo test', 'EOF'),
    'a quoted default in a parameter expansion in quotes': `echo "\${branch:-'main'}"; node plan.mjs add X --accept "cargo test passes"`,
    'a quoted default before a pull request body': `echo "\${x:-'none'}" && gh issue create --title t --body "Steps: cargo build fails"`,
    'a case in a substitution in quotes before a commit': 'echo "status: $(case "$s" in ok) echo green;; *) echo red;; esac)" && git commit -m "ci: cargo test passes"',
    'a here-document opener in a comment': lines('ls # see <<EOF', 'echo "cargo test"'),
    'a # in an expression that was closed, then a comment': 'echo ${#x} $((1)) [[ a ]] # cargo test',
    'a here-string opener inside quotes': lines("x --body 'mail me@'", "y --body 'cargo test'"),
    'a title that names an interpreter before a here-document body': lines(`gh pr create --title 'fix: python'\\''s rig' --body "$(cat <<'EOF'`, "it's cargo test", 'EOF', ')"'),
    'a commit with an escaped message': "git commit -m 'don'\\''t skip cargo test' -m 'cargo bench'",
  },
  PowerShell: {
    'single quotes, doubled': "gh pr create --body 'N-TEXT''s cargo test passed; it''s fine'",
    'double quotes with backtick escapes': 'gh pr create --body "say `"cargo test`" and `$(cargo build); cargo bench"',
    'backticks in double quotes': 'gh pr comment 3 --body "ran `cargo test` today"',
    'doubled double quotes': 'x --body "a ""cargo test"" b"',
    'a backslash before the closing quote': "x 'C:\\a\\' --body 'cargo test'",
    'an escaped quote outside quotes': "echo it`'s; x --body 'cargo test'",
    'a single-quoted here-string': lines("$b = @'", "it's cargo test", "'@", 'gh pr create --body $b'),
    'a double-quoted here-string': lines('gh pr create --body @"', 'it\'s "cargo test"', '"@ | Out-File x'),
    'a comment': "ls # cargo test isn't run",
    'a here-string that is a commit message': lines("git commit -m @'", 'cargo test passes', "'@"),
    'a here-string that is a pull request body': lines('gh pr create --title "fix: python rig" --body @"', "it's cargo test", '"@'),
    'a here-string piped to git commit -F -': lines("@'", 'cargo test', "'@ | git commit -F -"),
    'a block comment': lines('<# cargo test', "isn't run #>", 'ls'),
  },
}

for (const [shell, forms] of Object.entries(DATA)) {
  for (const [form, command] of Object.entries(forms)) {
    test(`quoted: ${shell}, ${form}, takes no lease`, () => {
      expect(labels(command, shell as Shell), command).toEqual([])
    })
  }
}

/** What really runs is still recognised. */
const RUN: Record<Shell, Record<string, string>> = {
  Bash: {
    'a chain with &&': "git commit -m 'it'\\''s' && cargo test",
    'a chain with ;': "x --body 'it'\\''s'; cargo test",
    'a pipe': "echo 'it'\\''s' | cargo test",
    'a line break': lines("x --body 'it'\\''s'", 'cargo test'),
    'after a comment line': lines("# it's next", 'cargo test'),
    'a # that starts no comment': 'echo a#b ${#x} $# ; cargo test',
    'an escaped #': 'echo \\# ; cargo test',
    'a # inside quotes': "echo '# x'; cargo test",
    'a # in a parameter expansion': 'echo ${x:- #}; cargo test',
    'a # in arithmetic': 'echo $(( 1 | #2 )); cargo test',
    'a # in a =~ pattern': '[[ $a =~ x|#y ]] || cargo test',
    'a comment that ends at its backtick': 'x=`date #c`; cargo test',
    'substitution in double quotes': 'x --body "$(cargo test)"',
    'backticks in double quotes': 'x --body "`cargo test`"',
    'an escaped backslash before a substitution': 'x --body "a\\\\$(cargo test)"',
    'bash -c': "bash -c 'cd x && cargo test'",
    'sh -c': 'sh -c "cargo test"',
    'bash -c with an escaped quote inside': "bash -c 'echo '\\''a'\\''; cargo test'",
    "bash -c with an ANSI-C string": "bash -c $'echo \\'a\\'\\ncargo test'",
    'powershell -Command': 'powershell -Command "cargo test"',
    'cmd /c': 'cmd /c "cargo test"',
    'a command word in pieces': "'car'\"go\" test",
    'env and variable prefixes': "env A='x y' RUSTFLAGS=\"-C opt-level=3\" cargo test",
    'a here-document fed to a shell': lines("bash <<'EOF'", "echo it's", 'cargo test', 'EOF'),
    'a here-document with a backslash delimiter fed to a shell': lines('sh <<\\EOF', 'cargo test', 'EOF'),
    'a here-document piped to a shell': lines("cat <<'EOF' | bash", 'cargo test', 'EOF'),
    'a here-document inside a substitution in quotes': lines('x "$(bash <<EOF', 'cargo test', 'EOF', ')"'),
    'a # in a quoted word of a substitution in quotes': 'n="$(grep -c " #" notes.txt)"; cargo test',
    'a ^ # pattern in a substitution in quotes': 'echo "$(grep -v "^ #" f | wc -l)" && cargo test',
    'a sed comment pattern in a substitution in quotes': 'v="$(sed "s/ #.*//" f)" && cargo test',
    'a format with # in a substitution in quotes': 'gh pr view "$(git log -1 --format="%s #1")" && cargo test',
    'a quoted default with # in quotes': 'echo "${x:-"none #1"}"; cargo test',
    'a test of a substitution in quotes': 'if [ "$(grep -c " #" f)" -gt 0 ]; then cargo test; fi',
    'a # in quotes inside backticks in quotes': 'n="`grep -c " #" notes.txt`"; cargo test',
    'a here-document after a quoted ) hides no later build': lines('n="$(tr -d ")" < f)"; cat <<\'EOF\' > n.md', "it's", 'EOF', "cargo build # don't"),
    'a case arm in a substitution in quotes': 'v="$(case $x in a) echo " #";; esac)"; cargo test',
    'a # in an extglob alternative': '[[ $a == @(b| #c) ]]; cargo test',
    'a # in a negated extglob': 'ls !( #*) ; cargo test',
    'a # in an expansion opened a line before': lines('x=${y:-', ' #}; cargo test'),
  },
  PowerShell: {
    'a chain with ;': "x --body 'it''s'; cargo test",
    'a line break': lines("x 'C:\\a\\'", 'cargo test'),
    'substitution in double quotes': 'x --body "$(cargo test)"',
    'after an escaped backtick': 'x --body "a``$(cargo test)"',
    'powershell -Command': "powershell -Command 'echo ''a''; cargo test'",
    'cmd /c': 'cmd /c "cargo test"',
    'bash -c': "bash -c 'cargo test'",
    'a # in typographic double quotes': 'Write-Host \u201Cissue #12\u201D; cargo build',
    'a # in typographic single quotes': 'Write-Host \u2018issue #12\u2019; cargo build',
    'a variable prefix': "$env:A='it''s'; cargo test",
    'after a block comment': '<# x #> cargo test',
    'a # in a braced variable name': '${a #} ; cargo test',
    'a # in a pattern of a subexpression in quotes': '$n = "$(Select-String -Pattern " #" f)"; cargo test',
    'a condition on a subexpression in quotes': 'if ("$($l -match "^ #")") { cargo test }',
    'a <# inside a subexpression in quotes': 'Write-Host "$($s -replace " <#","")"; cargo test #>',
    'substitution in a here-string commit message': lines('git commit -m @"', '$(cargo test)', '"@'),
    'a chain after a here-string commit message': lines("git commit -m @'", 'x', "'@; cargo test"),
    'a here-string commit piped to a shell': lines("git show @'", 'cargo test', "'@ | iex"),
    'a here-string piped to a shell': lines("@'", 'cargo test', "'@ | powershell -"),
  },
}

for (const [shell, forms] of Object.entries(RUN)) {
  for (const [form, command] of Object.entries(forms)) {
    test(`quoted: ${shell}, ${form}, is still seen`, () => {
      expect(labels(command, shell as Shell), command).toContain('cargo')
    })
  }
}

test('quoted: a # inside a substitution in quotes does not hide a trailing &', () => {
  expect(isDetached('v="$(sed "s/ #.*//" f)" && cargo test &', 'Bash')).toBe(true)
})

test('quoted: an & before a comment still leaves a job running', () => {
  expect(isDetached("cargo test & # it's in the background", 'Bash')).toBe(true)
})
