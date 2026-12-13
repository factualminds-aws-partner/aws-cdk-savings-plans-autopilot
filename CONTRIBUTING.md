# Contributing

1. Fork and create a branch.
2. `npm ci`
3. Make the change, with tests: pure logic goes in `src/core` with a unit test in `test/core`; infrastructure changes get a template assertion in `test/stack.test.ts`.
4. Run `npm run lint && npm run build && npm test && npm run synth:single`.
5. Open a pull request describing the change and why.

Changes that affect when or how much is purchased need a test that shows the new behaviour, and a note in the README.
