# tyxter-cli

Compatibility command for the official [@tyxter/cli](https://www.npmjs.com/package/@tyxter/cli).
Both packages are maintained by Tyxter and run the same CLI version.

Requires Node.js 22.12 or newer. No Docker or pnpm installation is needed.

```bash
npx @tyxter/cli --help
npx tyxter-cli --help
```

Sign in, or set `TYXTER_API_KEY` to your sandbox key in your environment, then start the
listener with either package:

```bash
npx tyxter-cli login --sandbox
npx tyxter-cli listen --from-now --forward-to http://localhost:3000/webhooks/tyxter
```

From January 19, 2027, a sandbox key reads production events and `simulate inbound` and
`tour` stop working:
[what changes](https://github.com/tyxter/tyxter-cli#sandbox-keys-from-january-19-2027).

See the [CLI documentation](https://github.com/tyxter/tyxter-cli#readme) for
webhook verification, state persistence, diagnostics, and commands.
