# Plugins and themes

Both are `.tar.gz` packages, installed by root under **Manage Plugins** or **Themes** in the admin panel.
Nothing in a package is ever run on the server.

## Plugin

`plugin.json` and `page.html` (up to 1 MB, with its styles, scripts and pictures inside it). Example: `examples/plugins/domain-overview`.

| Field | Meaning |
|---|---|
| `id` | 2 to 30 lower-case letters, digits or hyphens |
| `name`, `version`, `author`, `description` | Shown to root |
| `panels` | `["whm"]`, `["cpanel"]` or both |
| `rootOnly` | Admin panel: `false` also shows it to resellers (default `true`) |
| `operations` | What the page may ask the panel to do; see **API Documentation** in the admin panel |

The page runs in a sandboxed frame. It cannot read the panel's cookies, open other pages of the panel or reach the
network. It sends `{type: 'call', id, operation, args}` with `parent.postMessage` and gets `{type: 'answer', id, result}`
or `{type: 'answer', id, error}` back. Operations run with the rights of the person using the page. Operations for
logins, tokens and keys are not available. `{type: 'height', height}` sets the height of the frame.

    tar -czf domain-overview.tar.gz -C examples/plugins domain-overview

## Theme

`theme.json` only:

    { "id": "sand", "name": "Sand", "base": "light", "colors": { "bg": "#f6f0e4", "link": "#7a3b00", "primary": "#7a3b00" } }

`base` is `light` or `dark`; colours that are not named come from it. Themes whose text would be too hard to read are refused.
