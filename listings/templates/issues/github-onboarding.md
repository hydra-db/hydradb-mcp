Request for onboarding on the GitHub MCP Registry (github.com/mcp) and the VS Code MCP gallery.

- Registry name: {{registryName}} (https://registry.modelcontextprotocol.io/v0.1/servers?search={{registryName}})
- Version: {{version}}, active and isLatest: yes
- Packages / transports: npm {{npmPackage}} (stdio); remote {{remoteUrl}} (streamable HTTP; Sign in with {{title}} OAuth, or API key as Bearer token)
- Repository: {{repoUrl}}
- License: {{license}}
- What it does: {{description}}

Verification:
```
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search={{registryName}}"
curl "https://api.mcp.github.com/v0.1/servers?search=hydradb"
```
