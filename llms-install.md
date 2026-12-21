# Installing StateLode for an AI agent

StateLode is a hosted MCP server. There is nothing to clone, build or install.

1. Add a remote MCP server named `statelode` with this URL, using the streamable HTTP transport:
   `https://api.statelode.dev/mcp`
2. Do not set an API key or Authorization header. The server answers 401 with OAuth metadata, and the client opens the browser for sign-in.
3. The user signs in to StateLode (Google, GitHub or an emailed one-time code), picks which workspace the agent may use, and presses Continue.
4. Check the connection by calling `task_search` with a project slug from the `statelode://workspace` resource.

Example config for clients that use an `mcpServers` map:

```json
{
  "mcpServers": {
    "statelode": {
      "type": "streamableHttp",
      "url": "https://api.statelode.dev/mcp"
    }
  }
}
```

New users can sign up free at https://app.statelode.dev. Docs: https://statelode.dev/docs/
