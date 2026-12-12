# Changelog

## [Unreleased]

- MCP server 2.5.0: three tools that answer from the project's own jars, so an agent can stop guessing.
  `catalyst_resolve_import` gives the import line for a class, `catalyst_class_api` lists exactly what
  can be called on it, and `catalyst_compile_check` compiles a file in memory and suggests the fix for
  every name the compiler could not find. They need a JDK; the WPILib installer ships one.
- `catalyst_docs_read` and `catalyst_docs_search` mark Java examples that name a Catalyst or WPILib
  member which does not exist on the classpath.
- The server's instructions tell agents to read the class API, resolve imports and compile-check
  before handing a file back.

## [2.9.2] — 2026-10-17

- Bundle the published FrcCatalyst 2.0.0-rc.1 prerelease vendordep and refresh its offline tools,
  documentation and structural MCP knowledge graph.
- Prefer the current alpha-7 source when synchronizing tools, keeping historical fallback paths.
- Update compatibility and suite-installation documentation without changing project write permissions.

## [2.9.0] — 2026-10-05

- Add installed Catalyst suite apps to the launcher and refresh bundled documentation support.
