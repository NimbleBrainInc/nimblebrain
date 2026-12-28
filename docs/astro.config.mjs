// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightSidebarTopics from 'starlight-sidebar-topics';
import starlightLinksValidator from 'starlight-links-validator';
import { fileURLToPath } from 'node:url';
import { starlightThemeCss } from './src/theme/starlight.ts';

// https://astro.build/config
export default defineConfig({
  site: 'https://docs.nimblebrain.ai',
  vite: {
    resolve: {
      alias: {
        // The Server SDK pages show the package's tested examples by importing the files
        // themselves (`?raw`), so a page cannot show code the SDK's suite did not run.
        '@sdk-examples': fileURLToPath(
          new URL('../packages/server-sdk-py/examples', import.meta.url),
        ),
      },
    },
  },
  // Redirects for pages removed/merged in the architecture realignment, so
  // bookmarked and indexed URLs land on their replacements instead of 404ing.
  redirects: {
    '/api/overview': '/connect/mcp-endpoint/',
    '/api/mcp-endpoint': '/connect/mcp-endpoint/',
    '/api/authentication': '/config/instance-json/',
    '/api/bootstrap': '/connect/mcp-endpoint/',
    '/api/chat': '/connect/mcp-endpoint/',
    '/api/tools': '/connect/mcp-endpoint/',
    '/api/events': '/connect/mcp-endpoint/',
    '/api/health': '/deploy/observability/',
    '/config/bundles': '/config/connectors/',
    '/deploy/composio': '/gateways/composio/',
    '/guide/chat': '/using/chat/',
    '/guide/conversations': '/using/conversations/',
    '/guide/apps': '/using/connectors/',
    '/guide/files': '/using/file-context/',
    '/guide/workspaces': '/using/workspaces/',
    '/guide/team': '/using/users/',
    '/guide/mcp-connect': '/connect/external-clients/',
    '/cli/user': '/cli/overview/',
    '/cli/interactive': '/using/chat/',
    '/cli/bundle': '/using/connectors/',
    '/cli/skill': '/using/skills/',
    '/cli/config': '/config/credentials/',
    '/cli/credential': '/config/credentials/',
    '/cli/status': '/cli/overview/',
    '/cli/reload': '/cli/overview/',
    '/cli/telemetry': '/using/telemetry/',
    '/cli/automation': '/using/tasks/',
    // Extension pages moved into their own section.
    '/apps/facets': '/extensions/facets/',
    '/apps/lifecycle': '/extensions/lifecycle/',
    '/apps/notifications': '/host/notifications/',
    '/apps/placements': '/host/placements/',
    '/apps/custom-instructions': '/using/skills/#guidance-for-one-connector',
    '/mcp/host-resources': '/extensions/host-resources/',
    '/mcp/reserved-keys': '/extensions/reserved-keys/',
    // Host-integration pages split from the protocol extensions.
    '/extensions/placements': '/host/placements/',
    '/extensions/settings-sections': '/host/settings-sections/',
    '/extensions/admin-tools': '/host/admin-tools/',
    '/extensions/webhooks': '/host/webhooks/',
    '/extensions/notifications': '/host/notifications/',
    '/extensions/custom-instructions': '/using/skills/#guidance-for-one-connector',
    '/apps/manifest': '/host/manifest/',
    // A section root with no page of its own sends readers to the section's first page in
    // the sidebar, so a trimmed URL or a link to a section lands somewhere instead of 404ing.
    '/guide': '/guide/welcome/',
    '/using': '/using/chat/',
    '/mcp': '/mcp/overview/',
    '/connect': '/connect/external-clients/',
    '/extensions': '/extensions/overview/',
    '/host': '/host/overview/',
    '/apps': '/apps/overview/',
    '/cli': '/cli/overview/',
    '/config': '/config/nimblebrain-json/',
    '/gateways': '/gateways/composio/',
    '/deploy': '/deploy/docker/',
    '/api': '/connect/mcp-endpoint/',
  },
  integrations: [
    starlight({
      title: 'NimbleBrain',
      favicon: '/favicon.ico',
      logo: {
        light: './src/assets/nb-logo-full-light.svg',
        dark: './src/assets/nb-logo-full-dark.svg',
        alt: 'NimbleBrain',
        replacesTitle: true,
      },
      customCss: ['@fontsource-variable/jetbrains-mono', './src/styles/custom.css'],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/NimbleBrainInc/nimblebrain' },
        { icon: 'discord', label: 'Discord', href: 'https://nimblebrain.ai/discord' },
        { icon: 'x.com', label: 'X', href: 'https://x.com/nimblebraininc' },
      ],
      head: [
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;500;600;700&display=swap',
          },
        },
        // Colours and font stacks, projected from the runtime palette at build time.
        { tag: 'style', content: starlightThemeCss() },
      ],
      plugins: [
        starlightLinksValidator({ errorOnLocalLinks: false }),
        starlightSidebarTopics([
          {
            label: 'Getting Started',
            link: '/',
            icon: 'rocket',
            items: [
              { label: 'What is NimbleBrain?', slug: 'index' },
              { label: 'Quickstart', slug: 'quickstart' },
              { label: 'Installation', slug: 'installation' },
              { label: 'Core Concepts', slug: 'concepts' },
              { label: 'Architecture', slug: 'concepts/architecture' },
              { label: 'MCP Apps', slug: 'concepts/mcp-apps' },
            ],
          },
          {
            label: 'Using NimbleBrain',
            link: '/guide/welcome',
            icon: 'star',
            items: [
              {
                label: 'Interface tour',
                items: [
                  { label: 'Welcome', slug: 'guide/welcome' },
                  { label: 'The Interface', slug: 'guide/interface' },
                  { label: 'Settings & Preferences', slug: 'guide/settings' },
                  { label: 'Keyboard Shortcuts', slug: 'guide/shortcuts' },
                ],
              },
              {
                label: 'Working with the agent',
                items: [
                  { label: 'Chat', slug: 'using/chat' },
                  { label: 'Conversations', slug: 'using/conversations' },
                  { label: 'Workspaces', slug: 'using/workspaces' },
                  { label: 'Files', slug: 'using/files' },
                  { label: 'File Context', slug: 'using/file-context' },
                  { label: 'Spreadsheets and CSV files', slug: 'using/spreadsheets' },
                  { label: 'Skills', slug: 'using/skills' },
                  { label: 'Scheduled tasks', slug: 'using/tasks' },
                  {
                    label: 'Notifications',
                    items: [
                      { label: 'Overview', slug: 'using/notifications' },
                      { label: 'Delivering to a channel', slug: 'using/notification-channels' },
                      {
                        label: "When one doesn't arrive",
                        slug: 'using/notification-troubleshooting',
                      },
                      { label: 'Route reference', slug: 'using/notification-reference' },
                    ],
                  },
                ],
              },
              {
                label: 'Apps & connectors',
                items: [
                  { label: 'Connectors', slug: 'using/connectors' },
                  { label: 'Personal connectors', slug: 'using/personal-connectors' },
                ],
              },
              {
                label: 'Team',
                items: [
                  { label: 'User Management', slug: 'using/users' },
                  { label: 'Telemetry', slug: 'using/telemetry' },
                ],
              },
            ],
          },
          {
            label: 'MCP',
            link: '/mcp/overview',
            icon: 'seti:json',
            items: [
              { label: 'NimbleBrain and MCP', slug: 'mcp/overview' },
              { label: 'Protocol Support', slug: 'mcp/protocol-support' },
              {
                label: 'Connecting clients',
                items: [
                  { label: 'Connecting External Clients', slug: 'connect/external-clients' },
                  { label: 'MCP Endpoint Reference', slug: 'connect/mcp-endpoint' },
                ],
              },
              {
                label: 'Extensions',
                items: [
                  { label: 'Overview', slug: 'extensions/overview' },
                  { label: 'Lifecycle', slug: 'extensions/lifecycle' },
                  { label: 'Facets', slug: 'extensions/facets' },
                  { label: 'Host Resources', slug: 'extensions/host-resources' },
                  { label: 'Resource Arguments', slug: 'extensions/resource-arguments' },
                  { label: 'Reserved Keys', slug: 'extensions/reserved-keys' },
                ],
              },
            ],
          },
          {
            label: 'Building for NimbleBrain',
            link: '/build/',
            icon: 'puzzle',
            items: [
              { label: 'Build for NimbleBrain', slug: 'build' },
              { label: 'Which package do I need?', slug: 'build/packages' },
              {
                label: 'Server SDK (Python)',
                items: [
                  { label: 'Overview', slug: 'server-sdk' },
                  { label: 'Quickstart', slug: 'server-sdk/quickstart' },
                  {
                    label: 'Guides',
                    items: [
                      { label: 'Tools and annotations', slug: 'server-sdk/tools' },
                      { label: 'Host context', slug: 'server-sdk/host-context' },
                      { label: 'Reporting usage', slug: 'server-sdk/usage' },
                      { label: 'Announcing changes', slug: 'server-sdk/announcing-changes' },
                      { label: 'Skills', slug: 'server-sdk/skills' },
                      { label: 'Facets', slug: 'server-sdk/facets' },
                      { label: 'Lifecycle', slug: 'server-sdk/lifecycle' },
                      { label: 'Host resources', slug: 'server-sdk/host-resources' },
                      { label: 'Server Card', slug: 'server-sdk/server-card' },
                      { label: 'Notifications', slug: 'server-sdk/notifications' },
                      { label: 'Data', slug: 'server-sdk/data' },
                    ],
                  },
                  { label: 'Observability', slug: 'server-sdk/observability' },
                  { label: 'Errors', slug: 'server-sdk/errors' },
                  { label: 'Testing', slug: 'server-sdk/testing' },
                  { label: 'Compatibility and stability', slug: 'server-sdk/compatibility' },
                  {
                    label: 'API reference',
                    // Written from the package's docstrings by `bun run reference`.
                    items: [{ autogenerate: { directory: 'server-sdk/reference' } }],
                  },
                ],
              },
              {
                label: 'Host Integration',
                items: [
                  { label: 'Overview', slug: 'host/overview' },
                  { label: 'Manifest Reference', slug: 'host/manifest' },
                  { label: 'Placements & Navigation', slug: 'host/placements' },
                  { label: 'Settings Sections', slug: 'host/settings-sections' },
                  { label: 'Admin-only Tools', slug: 'host/admin-tools' },
                  { label: 'Inbound Webhooks', slug: 'host/webhooks' },
                  { label: 'Notifications', slug: 'host/notifications' },
                  { label: 'Deliveries', slug: 'host/deliveries' },
                ],
              },
              {
                label: 'App Views',
                items: [
                  { label: 'App Overview', slug: 'apps/overview' },
                  { label: 'Synapse SDK', slug: 'apps/synapse' },
                  { label: 'Tool Results & Content Routing', slug: 'apps/tool-results' },
                  { label: 'MCP App Bridge', slug: 'apps/bridge' },
                  { label: 'UI Resources', slug: 'apps/ui-resources' },
                  { label: 'Layout Views', slug: 'apps/layout-views' },
                  { label: 'Theming', slug: 'apps/theming' },
                  { label: 'Local Development', slug: 'apps/local-dev' },
                  { label: 'Example: Hello World App', slug: 'apps/hello-world' },
                ],
              },
            ],
          },
          {
            label: 'CLI',
            link: '/cli/overview',
            icon: 'seti:shell',
            items: [
              { label: 'Overview', slug: 'cli/overview' },
              { label: 'npx nimblebrain', slug: 'cli/nimblebrain' },
              { label: 'Running the server', slug: 'cli/serve' },
              { label: 'Managing secrets', slug: 'cli/secrets' },
              { label: 'Dev mode', slug: 'cli/dev' },
            ],
          },
          {
            label: 'Configuration',
            link: '/config/nimblebrain-json',
            icon: 'setting',
            items: [
              { label: 'nimblebrain.json', slug: 'config/nimblebrain-json' },
              { label: 'Local Models', slug: 'config/local-models' },
              { label: 'Run on Your Subscription', slug: 'config/subscriptions' },
              { label: 'instance.json', slug: 'config/instance-json' },
              { label: 'workspace.json', slug: 'config/workspace-json' },
              { label: 'Connector Configuration', slug: 'config/connectors' },
              { label: 'Credentials', slug: 'config/credentials' },
              { label: 'Secrets', slug: 'config/secrets' },
              { label: 'Connector Providers', slug: 'config/connector-providers' },
              { label: 'Connectors Catalog', slug: 'config/connectors-catalog' },
              { label: 'Logging', slug: 'config/logging' },
              { label: 'Feature Flags', slug: 'config/features' },
              { label: 'Branding', slug: 'config/branding' },
              { label: 'Environment Variables', slug: 'config/environment' },
            ],
          },
          {
            label: 'MCP Gateways',
            link: '/config/connector-providers',
            icon: 'puzzle',
            items: [
              { label: 'Composio', slug: 'gateways/composio' },
              { label: 'Smithery', slug: 'gateways/smithery' },
              { label: 'MCP360', slug: 'gateways/mcp360' },
              { label: 'Obot', slug: 'gateways/obot' },
            ],
          },
          {
            label: 'Deployment',
            link: '/deploy/docker',
            icon: 'cloud-download',
            items: [
              { label: 'Docker Compose', slug: 'deploy/docker' },
              { label: 'White-labeling', slug: 'deploy/white-label' },
              { label: 'Security', slug: 'deploy/security' },
              { label: 'Observability', slug: 'deploy/observability' },
            ],
          },
        ]),
      ],
    }),
  ],
});
