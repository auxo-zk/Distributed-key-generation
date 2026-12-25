#!/usr/bin/env bash
# Run every test file in its own process: proofs of several files need too
# much memory together. Accepts filters of files, such as --testPathPattern.

jest() {
    node --experimental-vm-modules node_modules/jest/bin/jest.js "$@"
}

files=$(jest --listTests "$@") || exit 1
if [ -z "$files" ]; then
    echo 'No tests found'
    exit 1
fi

failed=()
while IFS= read -r file; do
    jest --runInBand --runTestsByPath "$file" < /dev/null || failed+=("$file")
done <<< "$files"

if [ ${#failed[@]} -gt 0 ]; then
    printf 'Failed: %s\n' "${failed[@]}"
    exit 1
fi
echo 'All test files passed'
