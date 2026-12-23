# Change Log

All notable changes to the "zephyr-workbench" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

### Applications
- The Add Application wizard has an "Automatic" toolchain, selected by default when no Zephyr SDK is registered or detected. The application's files are written at once, set to the global SDK (`sdk: global`). Then, in a notification that can be cancelled, Zephyr Workbench uses the global SDK compatible with the workspace's Zephyr, adds the board's GNU toolchain to it if missing, or else installs the minimal SDK of the version the Zephyr tree recommends with only that toolchain, globally in the home folder. The application is added to VS Code once this is done; a cancelled or failed download keeps it.
- When a build set to the global SDK could take another SDK than the one Automatic prepared, the application is set to the path of the prepared SDK instead. This happens for example with Zephyr 3.7 when SDK 0.17.4 is installed: Zephyr accepts that SDK, although it is not compatible.

### Toolchains
- A global Zephyr SDK install that is cancelled or fails no longer leaves a half unpacked toolchain, which the next install took for a complete one. What is incomplete is deleted, as is an SDK the install added without any complete toolchain; complete toolchains stay. A toolchain left half unpacked by an interruption, such as a computer that shut down, is no longer listed as installed, and the next install completes it.
- The Toolchains view lists the Xtensa toolchains of a Zephyr SDK too, and Add Toolchain no longer offers those already installed.

### Host Tools
- New host tools installs go to the `.zephyr-workbench` folder of the home folder (`$VSCODE_PORTABLE/.zephyr-workbench` in portable mode), next to the MCP and Devicetree Manager data. Host tools that an earlier version installed in `.zinstaller` keep being used until they are reinstalled: Reinstall host tools installs them in `.zephyr-workbench` and leaves `.zinstaller` as it is.
- Once the host tools are reinstalled, `.zinstaller` is no longer used and can be deleted by hand. Before deleting it, recreate the dedicated venvs of west workspaces on Windows (they run on its Python), and do a pristine build of older build folders.
- The Host Tools Manager shows the folder in use, and its Source column calls the bundled tools "Workbench" instead of "Zinstaller".

### Debug Manager
- With the OpenOCD runner, the debug server no longer gets `--config openocd.cfg`. That argument replaced the board's own OpenOCD config: boards that set `--config` in their runners.yaml stopped on "Can't find openocd.cfg", and west could not start for boards without a `support` folder. The gdb.cfg that stops OpenOCD when the debugger detaches is now passed with `--cmd-pre-init`. Launch configurations written by an earlier version are brought to this form when a debug session starts, without applying them again.
- A `--config` added to the OpenOCD arguments in the Debug Manager now replaces the board's config instead of being added to it, as with plain `west debugserver`. To keep the board's `support/openocd.cfg` and add a file of your own, also add `--config openocd.cfg`, or load your file with `--cmd-pre-init "source {<file>}"`.

## [4.3.8]

### pyOCD Manager
- A CMSIS-Pack download that breaks off is tried once more before it is reported as failed, as a user would install again. The pyOCD output then says "did not complete: installing once more". Debug Manager Apply, Install target support and the manage_runners tool do the same.

## [4.3.7]

### West Workspace
- On Windows, adding a west workspace whose path is longer than 50 characters shows a warning, as long paths can make builds fail. Learn More opens the Known Issues page, which recommends a short path such as `C:\zephyrproject` or a Dev Drive. The manage_west_workspace tool returns the same warning.

### Runners
- OpenOCD TI updated to 1.5.2, with TI's bug fixes for CC35XXE.

### Debug Manager
- For a QEMU board, the GDB port field now shows the port QEMU listens on (1234, or the value of `CONFIG_QEMU_GDBSERVER_LISTEN_DEV`) the first time the Debug Manager opens. Before, it showed 3333 and the debugger could not reach QEMU unless the port was changed by hand.

### pyOCD Manager
- A CMSIS-Pack whose download fails is reported as failed. Before, the pyOCD Manager said "Last operation finished: install-pack" while nothing was installed. Debug Manager Apply, Install target support and the manage_runners tool report the failed download too, instead of "no CMSIS-Pack provides this target".

### Kconfig Manager
- The Kconfig Manager waits up to 30 seconds for the Kconfig server instead of 15. On a busy machine, it could fail to load with "RPC 'get_tree' timed out after 15000ms".

### Host Tools
- On Windows, the host tools, venv and runner installers work when VS Code was started from a PowerShell 7 terminal. Before, they stopped on "PowerShell script execution appears disabled" although scripts were allowed: the Windows PowerShell the extension starts inherited PowerShell 7's module folders and could not load its own commands. These folders are now left out, as PowerShell 7 itself does when it starts Windows PowerShell.

## [4.3.6]

### Build
- Changing the board, the toolchain, sysbuild, the snippets or the shields of a build configuration now rebuilds it from scratch. Before, the build failed (west refuses another board in the same build folder) or quietly kept the previous toolchain.
- Compiler errors of a build show in the Problems view.

### Toolchains
- The Arm GNU toolchain downloads again: when a download is answered without the file, the next download method is tried instead of saving an empty archive.
- The Zephyr SDK version no longer ends with a stray line break in the Toolchains view.

### Runners
- Install Runners shows the udev rules as installed once they are.

### Host Tools
- Fedora 41 and newer: the development tools install, with the group ids dnf5 knows, and ccache, libusb1-devel and gawk are installed too.
- Arch Linux: base-devel and which are installed, so the Python packages that need a C compiler install.

### Other
- The prompt to apply CMake settings only shows when the CMake Tools extension is installed.

## [4.3.5]

### Kconfig Manager
- Save opens a dialog with Save and exit, Save and Cancel. It reminds you that a pristine build discards saved values, with a link to export them to prj.conf.
- Checkboxes, buttons and fields have clearer borders, and string, int and hex values show as text fields. Keys typed in a text field no longer act as tree shortcuts.
- Exporting to prj.conf writes only the lines the next build needs. A value set back to its default is written when another file, such as the board defconfig, sets it otherwise, and a line the build no longer needs is removed instead of being set to n. Disabled options are written as `CONFIG_FOO=n`.
- On Windows, the Kconfig tree loads when CMake moves the menuconfig command to a script, as it does with a deep build folder or many modules. Running the CMake configure stage again is only suggested when build.ninja is missing.

### Applications
- The inline Kconfig button of an application or build configuration opens the Kconfig Manager instead of guiconfig.
- The shield picker also lists the shields of the board roots the application and its build configuration add, as the board picker does.

### AI Manager
- The Third-party skills page is now Third party. It lists the MCP servers of Silicon Labs, STMicroelectronics, Renesas, Infineon, Nordic Semiconductor, Espressif, Microchip, NXP and Analog Devices above the skill collections, with the setup steps where they are known.

### Host Tools
- The Linux installer finds the package manager of distributions derived from Ubuntu, Debian, Fedora, RHEL or Arch, such as Linux Mint, Rocky Linux or Manjaro.
- The Linux host tools install on arm64 hosts, with the system Python.
- The Ubuntu version is read from /etc/os-release, so lsb_release is no longer needed. System packages install as root without sudo, as in a container, and the portable Python is unpacked when FUSE is missing.

### Other
- Updated npm dependencies.

## [4.3.4]

### Terminal
- When Command Prompt is the default terminal, a command over its 8191 character limit, or a PATH too long to add the Zephyr tools to, shows a warning with a link to the Known Issues page on switching to PowerShell or Git Bash. A build whose command was too long reconfigures on the next build.

### Other
- Updated ModusToolbox Programming Tools to 2.0.0.2521.
- Updated npm dependencies.

## [4.3.3]

### Applications
- Samples and tests that modules list in their `zephyr/module.yml` can be used as templates: MCUboot, the Rust module tests, and the samples, applications and tests of the nRF Connect SDK. So can those of a manifest repository, such as the app and tests of an example-application workspace.
- Zephyr 4.5: each image of a multi-image test and samples nested in another sample are listed, and test folders that cannot be built are no longer offered.
- Typing in the template field opens the list again after a pick.

### Boards
- Each board target shows its own name, not the name of another target in the same board folder.
- The board picker of an application also lists the boards its build adds: `BOARD_ROOT` in its CMakeLists.txt or build arguments, the board roots of `EXTRA_ZEPHYR_MODULES`, and those an earlier build recorded.
- When west cannot list boards because its Python environment lacks a module, the message names the module and the environment, with a button to recreate a dedicated or global venv.

### AI Manager
- Agents find the same samples and tests, with their titles on Zephyr 4.5.

### Other
- Debugging on Windows no longer fails with exit code 255 when PATH holds a folder with parentheses, such as Program Files (x86). Install the host tools again to get the fixed environment script.
- Updated npm dependencies.

## [4.3.2]

### AI Manager
- Antigravity replaces Gemini CLI in the list of agents.
- A simpler Examples tab.

## [4.3.1]

### AI Manager
- Agents flash the board, set up and run debug sessions (breakpoints, stepping, variables, registers, memory and Cortex-M fault decoding), install and configure the flash and debug runners and pyOCD packs, and run commands in the Zephyr environment of an application or west workspace.
- Agents can open the Debug Manager, Install Runners, the pyOCD Manager, the RAM and ROM plots, Puncover and the West Dashboard for you.
- New Examples tab next to Permissions, with requests to try.
- Confirmation dialogs show the exact command that will run. The Core preset also asks before flashing, debugging, installing runners and running a command.

### Debug Manager
- A custom J-Link path no longer adds the `--jlink` option west refuses, and paths with spaces are quoted.
- A launch.json with comments is read instead of being replaced.
- Cortex-Debug with J-Link shows the Zephyr threads when the build has `CONFIG_DEBUG_THREAD_INFO`.
- The debug west wrapper uses the Python environment of the application.

### Other
- Flash no longer passes `--board` to `west flash`.
- Install Runners reports a failed install, and still records the runners that did install.

## [4.3.0]

### AI Manager (new)
- Connect your AI coding agent (Claude Code, Codex, Copilot, Cursor, Gemini CLI and more) to Workbench for Zephyr through a local MCP server, plus the Zephyr Project MCP server and third-party Zephyr agent skills.
- Agents build and fix errors, set up applications, toolchains and west workspaces, read Kconfig, devicetree and memory usage, and run DT Doctor, SBOM and ECLAIR.
- Hardware in the loop: agents read a connected board's serial output and, after asking you, send it commands such as Zephyr shell commands.
- Agents ask before changing or installing anything, and only local connections are accepted.

### Sidebar
- Reorganized into Get Started, Managers and one Toolchains & Host Tools view, with a warning when the host tools need an update.

### Other
- Fixes for Verify Host Tools, the Install Runners panel, Kconfig Manager exports and the board picker.
- The Arm GNU Toolchain downloads from Arm's new GitLab package registry.
- Downloads no longer need the File Downloader extension.
- The Debug Manager works with boards whose metadata lists no architecture.
- New Zephyr terminals set up the environment after your shell's own startup files, so those no longer override it.

## [4.2.1]

### Other
- Updated npm dependencies (zod, eslint, prettier).

## [4.2.0]

### Kconfig Manager
- Fixed the Kconfig Manager failing to open on Windows with a `_KconfigIOError` on `osource "$(ZEPHYR_<MODULE>_KCONFIG)"`. The build environment is now read correctly from `build.ninja` on Windows, instead of silently falling back to a partial reconstruction that was missing the per-module Kconfig paths.
- When that fallback is used, the reason is now shown in the panel and in the Kconfig output channel, and a failure to load explains what is missing rather than surfacing the raw parser error.

### SBOM - SPDX
- Raised the upload size limit to 80 MB.
- SDK and application documents are now scanned under their own labelled project, so results are grouped per scanned document.

### Other
- Updated npm dependencies.

## [4.1.1]

### Terminal
- Fixed builds and host-tool commands failing when the default terminal profile is a shell other than bash or zsh (fish, dash, ksh, plain sh): those shells now fall back to a supported one instead of breaking the environment setup. Previously only tcsh/csh were handled.
- Listing remote git tags and branches (west workspace and SDK wizards) no longer depends on the Zephyr environment being set up first, and reports an error instead of hanging when it fails.

## [4.1.0]

### Debug Manager
- Added QEMU debugging: Zephyr QEMU emulator boards can now be debugged from the Debug Manager through the `debugserver_qemu` target, on both the C/C++ and west debugserver backends. The GDB port is read from Kconfig (with an Open Kconfig shortcut) and the emulator's serial console is surfaced in the Debug Server output channel.
- The runner dropdown now lists compatible runners first, with a **Show all runners** toggle for the rest.
- Added sysbuild domain selection: when the selected build configuration uses sysbuild, a Domain dropdown appears and every deduced value (program path, runners.yaml artifacts, gdb path, SVD, session name) follows the chosen domain. Session names carry the domain, so one entry per domain can coexist for the same application and build configuration.
- The auto-detected SVD is now back-filled for reused launch entries and is no longer cleared when the runner or backend changes.

## [4.0.1]

### Other
- Migrated to the eslint 10 flat config and raised the TypeScript floor to 5.9.3.
- Replaced the retired shields.io Marketplace badges with badgen.
- Dependency and GitHub Actions updates.

## [4.0.0]

### Kconfig Manager (new)
- Added a Kconfig Manager to the Applications view: a menuconfig/guiconfig-style GUI for editing an application's Kconfig options.

### Global Zephyr SDK (new)
- The Zephyr SDK can now be installed and used globally (via `west sdk`): detected automatically, shown with a [global] badge in the Toolchains view, selectable as an application toolchain, and removable from disk.

### Cortex-Debug backends (new)
- Added Cortex-Debug backends to the Debug Manager as an alternative to the built-in debug setup, with per-backend and per-runner options.

### pyOCD Manager (new)
- Added a pyOCD Manager and reworked pyOCD target-pack setup.

### SBOM - SPDX
- Added Build SPDX 3: generates an SPDX 3.0 (JSON-LD) SBOM on supported Zephyr versions (4.5.0+), with an SPDX 2.3 fallback offer on older ones.
- Added Full SBOM Total verification (SPDX > Analysis): builds the SBOM when needed, merges the west spdx document set into one packages-only document, checks it against the SBOM Total service and reports the verdict with triage details; PDF, DOCX and Markdown reports via SPDX > Create Report.
- The SPDX version follows the Zephyr tree capability (`sbomTotal.spdxVersion`: auto | 2.3 | 3.0), with no scan-time fallback between versions.
- Replaced the local `.venv-spdx` analyzers (ntia-checker, sbom2doc, cve-bin-tool and their Install dependencies command): those engines now run server side.
- New settings `sbomTotal.baseUrl`, `sbomTotal.failOn`, `sbomTotal.includeSdk`; personal API token via Set SBOM Total API Token (stored in SecretStorage), with a built-in default token and anonymous retry.

### Host Tools
- Added an Advanced (selective) installation mode: choose individual tools, Python source, and requirements, with per-OS panels for Windows, Linux, and macOS.
- Made installs more robust: mirror fallback for downloads, continue-and-report on step failures, working Cancel, and better error reporting.

### West Manager
- Added west blobs support (fetch on import, plus a Blobs list/fetch/clean menu).
- Manifest editing in place, full/minimal module modes, data-driven version-aware templates, and workspace creation in a named subfolder.
- Added an optional dedicated Python venv per west workspace (and per application).

### Toolchains and IntelliSense
- Show installed toolchains under each Zephyr SDK and prune entries whose folder no longer exists.
- Warn on Zephyr SDK / Zephyr version incompatibility.
- Added a clangd IntelliSense option; cpptools/cortex-debug extension installs no longer block.
- Simplified the SDK toolchain menu: dropped the redundant Add Toolchain entry, renamed to Add compiler suite to SDK.

### Applications view
- Added a per-application Code Explorer (reveals files in the Explorer view, opens the app's Zephyr terminal).
- Added build-insight tabs to the Workbench Dashboard.
- Grouped build-configuration options under "Arguments & Environment", and grouped app and build-config context menus under a Build Configuration submenu (Set Default Runner is now Set Default Flash Runner).
- Add Application no longer requires a registered toolchain to open (detected global SDKs count); its toolchain list now offers an "Add new toolchain..." entry that opens the Add Toolchain wizard, and the list refreshes as toolchains are added or removed.

### Install Runners
- Added TI OpenOCD (CCSTUDIO-OPENOCD) as an installable OpenOCD variant.
- Updated OpenOCD ESP32 to v0.12.0-esp32-20251215 and ModusToolbox Programming Tools to 1.9.0.2261.
- Aligned the Install-column icons into fixed slots.

### Terminal
- Improved POSIX shell support on Windows (Git Bash, MSYS2, Cygwin).
- Added fail-safe handling for tcsh/csh shells.

### Other
- Added GitHub Actions CI with tag-driven release automation.
- Various fixes: environment variable handling in board discovery, Homebrew-based macOS installs, form resets in the Debug Manager, sidebar layout and ordering.

## [3.2.1]

### Board selection
- Board discovery now works across all supported Zephyr versions, including older hardware models that do not expose the newer `west boards` fields (previously no boards were detected on those versions).
- Added an **Enter custom board** option in the Change Board picker and the New Application panel, so a board that discovery cannot find, or any time the search fails or returns nothing, can be entered by hand.

### Runners and debug tools
- Added one-click **J-Link install** from the Runners view, with J-Link detection in the Debug Manager.
- Fixed J-Link setup on Windows.
- Made host tools elevation reliable and surfaced installation errors instead of failing silently.

### Other
- Curated the LLVM version suggestions with a show-all toggle.
- The Add West Workspace wizard now closes automatically when the import starts.

## [3.2.0]

### Rust toolchain support (new)
- Added Rust toolchain support, installable via standalone download or rustup, with an **Enable Rust** option in the West Manager and the west workspace import wizard (it imports the `zephyr-lang-rust` module).
- Made the Rust toolchain selection orthogonal to the C toolchain, and showed the linked C toolchain location in the Rust link picker.

### Host Tools
- Added a Zinstaller / System source selector to the Host Tools Manager.
- Bundled MinGW host tools.
- Fixed Host Tools install failing when the user path contains spaces.

## [3.1.0]

### Devicetree Manager (new)
- Added a **Devicetree Manager** row to the Zephyr shortcut tree. Opens a visual editor for pin muxing and the devicetree of the selected application + build configuration, with a Generate action that writes `boards/<board>.overlay`.
- Added a **DT Manager** status-bar item next to Build / Debug. Appears automatically when the active editor is a devicetree source file (`.overlay`, `.dts`, `.dtsi`) belonging to a resolved Zephyr application, and opens the manager preselected to that application.
- The editor ships in a separate companion extension, **Devicetree Manager for Zephyr** (`Ac6.devicetree-manager-for-zephyr`). Install it from the marketplace to enable the feature.
- The Workbench remains fully usable without the companion installed. Clicking the row without it shows a friendly install hint; every other Workbench feature is unaffected.

## [3.0.3]

### [Partial] Breaking changes
- `tasks.json` is no longer used by the extension. Build/debug/run arguments must now be added directly in the extension (per-application Extra Args / build configuration), not in `.vscode/tasks.json`.
- IntelliSense is now driven by the C/C++ extension's `c_cpp_properties.json` instead of `tasks.json`-based configuration.
- **Recommended migration:** delete `.vscode/tasks.json` from existing applications, or re-import the applications to regenerate the project state cleanly.

### Added
- Support for West workspace applications (applications living inside a West workspace are now first-class).

## [2.7.8]

### West Manager (new)
- Added a West Manager view for managing workspace manifests, with a dedicated west icon in the shortcut view, panel tab, and command
- Added a Modules subfolder option and required a `west.yml` subfolder when importing template workspaces
- Allowed a custom `west.yml` subfolder in template workspace import
- Added optional extra projects to west workspace templates and made template projects editable
- Showed west import progress with cancel support
- Added a tooltip next to `Projects:` in Add West Workspace
- Removed `cmsis`, `cmsis-dsp`, and `segger` from default minimal templates
- Standardized west workspace action labels and renamed/moved several west manager labels

### West Workspace Applications (new)
- Added West workspace applications and a West-workspace choice in the Add Application UI
- Added a status-bar picker for the selected west workspace app, and showed Build/Debug for files outside an app folder
- Made the dashboard fall back to the selected west workspace app for files outside an app folder
- West workspace tree: hid chevron on empty env rows, added `SNIPPET_ROOT`, reordered roots, fixed Select Application right-click, and ticked the selected app
- Always elected a selection when at least one west workspace app is declared
- Fixed debug launch generation for West workspace apps

### Applications
- Application tree: added a toolchain row with right-click change, vendor icon, and SDK name
- Application tree: hid expand chevron on empty leaves while keeping `EXTRA` group expandable
- Add Application: explained why an imported folder isn't detected as a Zephyr app and accepted `prj*.conf`
- Renamed the customize template label
- Rejected application paths containing spaces
- Fixed the app creation toolchain guard so it isn't limited to the SDK
- Added an application context-menu command to create custom tasks in `tasks.json`
- Fixed application panel refresh after create/import
- Stored project settings as absolute paths and kept portable paths only for env extras

### Dashboard
- Renamed the Dashboard to Workbench Dashboard and added a West Dashboard
- Added a tabbed Zephyr dashboard layout, a sys-init panel, and RAM/ROM tabs with ELF size breakdown
- Updated the summary layout/content and made some fields clickable
- Changed the panel tab title to Zephyr Dashboard (internal IDs untouched)

### Debug Manager
- Cleared stale debug configs on toolchain changes
- Hardened debug configuration input resolution
- Disambiguated workspace app debug configurations
- Improved runner detection UX for STM32CubeCLT, pyOCD, and hidden-path runners
- Improved runner detection and launch config handling
- Preserved the saved runner and threw a clear error on a missing build config

### Build & Tasks
- Synced `compile_commands` path with sysbuild and refreshed IntelliSense
- Migrated C/C++ setup to `c_cpp_properties.json`
- Centralized Zephyr task execution and unified west build reconfigure logic for commands and tasks
- Detected Zephyr workspaces from settings and built direct tasks dynamically without writing them to `tasks.json`
- Reworked the flash runner task flow and removed managed task marker logic
- Refactored board discovery to use `west boards`, fixed target expansion, and preserved board revisions
- Added a relative settings path option for apps and supported portable VS Code path variables in path settings
- Removed the pristine build mode setting and UI

### Toolchain
- Added ARM GNU toolchain support

### Host Tools
- Added `libftdi` and `hidapi` to the macOS host-tools install

### Misc
- Clarified the global venv action and added a local venv picker for applications
- Sourced env when opening a terminal on an existing project
- SPDX: unified local venv setup and ran SPDX commands directly (removed SPDX entries from `tasks.json`)
- Removed obsolete OpenOCD settings path handling

## [2.7.5]

### Applications
- Improved the Add Application flow with better loading and error handling
- Added clearer errors when the selected west workspace is missing `boards/` or `samples/`
- Added test templates to the application creation picker
- Fixed git revision ordering when listing available revisions for app creation

### Toolchain
- Added support for storing real `ZEPHYR_TOOLCHAIN_VARIANT` values in the project toolchain setting, with automatic migration from the legacy `zephyr_sdk` value
- Added optional LLVM/Clang toolchain download for Zephyr SDK `1.x+` minimal installs
- Added LLVM selection when creating applications and when changing the project toolchain
- Improved the SDK import panel by loading toolchain data asynchronously for faster opening
- Grouped Xtensa minimal toolchains in a collapsed section to make SDK toolchain selection easier to scan

### Debug Manager
- Fixed the browse spinner so it stops correctly when the action is cancelled

### West Workspace
- Added an Analog Devices `hal_adi` west workspace template

## [2.7.0]

### Debug Manager
- Reused a single temporary CMake-only build to collect generated debug data
- Fixed default debug runner selection from temporary `runners.yaml` data
- Cleared `Runner Path` when changing the selected runner
- Added OpenOCD default display and SDK-specific OpenOCD path handling
- Added flash runner to be always shown in apps
- Added west Flags
- Runners: updated modustoolbox

## [2.6.6]

### Install Runners
- Fixed ModusToolbox installation and OpenOCD detection
- Fixed JLink executable name on Linux
- Centralized debug tool version probing and runner detection

## [2.6.5]

### Install Runners
- Added OpenOCD Infineon installation support on Linux and Windows

## [2.6.4]

### Snippets
- Fixed snippets not being passed to the build command on Linux

## [2.6.3]

### Build
- Fixed sysbuild enabled build 
- Fixed multibuild `compile_commands.json` selection for IntelliSense
- Fixed MCUBoot Python interpreter resolution with sysbuild

### Debug Manager
- Improved pyOCD debug runner arguments 

## [2.6.2]

### Debug Manager
- Fixed `ST-LINK GDB Server` detection on Linux
- Avoided creating `launch.json` when no debug runner is selected

### Commands
- Avoided duplicated command entries by running commands directly without relying on `tasks.json`

## [2.6.1]

### Applications
- Fixed project parsing 

## [2.6.0]

### Optimization
- Improved project parsing performance

### Build
- Added basic Dockerfile support for development environment

### Debug Manager
- Added automatic SVD detection for STM32 boards

### Memory Analysis
- Added RAM and ROM plot visualization

### Applications
- Added support for custom arguments (runners)

### Static Code Analysis
- Refactored ECLAIR Manager panel (MVP redesign with presets support)

## [2.5.2]

### Toolchain
- Fixed parsing for Zephyr SDK 1.0.0

## [2.5.1]

### Debug Manager
- Disabled `Runner Path` only for `ST-LINK GDB Server`
- Fixed `STM32CubeCLT` version detection

## [2.5.0]

### Applications
- Removed `CONF_FILE` from build configuration environment variables
- Reorganized `EXTRA_*` variables under a single `EXTRA` parent node in the Applications tree

## [2.4.0]

### Install Runners
- Added support for OpenOCD variants in Install Runners
  - OpenOCD Zephyr
  - OpenOCD ESP32
  - OpenOCD xPack
  - OpenOCD Custom

### Applications
- Added debug preset support and related UI improvements

### Project
- Refactored application context menu organization

## [2.3.0]

### UI
- Improved text details in action buttons
  - Changed Run to Flash in the inline button
  - Changed Run to Flash/Run in the context menu

### Static Code Analysis
- Fixed DT Doctor
- Fixed and improved ECLAIR Manager

### Commands
- Run commands in the background without creating entries in tasks.json for
  - DT Doctor
  - ROM Report
  - RAM Report
  - GUI Config
  - Menu Config
  - Harden Config

### Snippets
- Added support for snippets

## [2.2.1]
- Remove support for PowerShell 7

## [2.2.0]

### Debug Manager
- Added support for the ST-LINK GDB server debug runner

### Static Code Analysis
- Added support for ECLAIR
- Added support for Devicetree diagnostics (dtdoctor) 

### Tests
- Added unit tests 

### Build 
- Fixed build failure when using `--sysbuild` together with `CONF_FILE` and/or `EXTRA_CONF_FILE`

### Others
- Minor fixes in the West Workspace and Debug Manager
- Full support for PowerShell 7


## [2.1.0]

### Debug Manager
- Fixed default reset behavior and avoided scanning until the view is opened
- Pre-filled "Select the application to debug" when launching Debug from an application

### Multi-build
- Added remove actions for build configurations and default runner

### UI
- Disabled "Sample project" selection while samples are loading

### Host Tools & Runners
- Refreshed Host Tools versions after project creation (no VS Code reload needed)
- Refreshed runner `path` from YAML immediately after install

### West Workspace
- Added warning when initializing into a path that already has a west workspace
- Ensured west manifest revision/version updates correctly after `west update`
- Added Minimal/Full option when creating west workspace from template

## [2.0.4]

- Fetch toolchains per version remotely with inline spinner feedback

## [2.0.3]

- Update documentation to standardize the new extension name Workbench for Zephyr
- Adjust website and documentation titles for consistency across pages

## [2.0.0]

### DTS
- Support DTS LSP (Kyle Bonnici) out of the box

### Host Tools
- Add Host Tools panel to check, manage, and add custom host tools
- Update host tools packages and platform support; clarify Python/venv guidance
- Provide cross-OS environment management via `env.yml` (Windows/macOS/Linux) with global/local env
- Install portable Python on Linux when system Python is below minimum

### Runners
- Rename "Install Debug Tools" to "Install Runners" with a dedicated management panel
- Improve Install Runners panel UX and performance; auto-detect runners from common paths
- Support Nordic runners: nrfjprog and nrfutil
- Support Silicon Labs Simplicity Commander
- Simplify adding custom runners and tools via Extra Runners

### Debug
- Improve Debug Manager performance, UX and error reporting

### UI & Performance
- Add spinners across panels and auto-detected fields to indicate long operations
- Improve panel content parsing for faster load times

### Misc
- Reorganize sources into subfolders
- Improve error reporting and stability
- Update Zephyr OpenOCD and cross-platform build scripts; bump zinstaller to v2.0
- Refine PowerShell policy, try to avoid powershell resctrictions on windows

## [1.3.37]

- Fix west_wrapper generation
- Fix missing runners

## [1.3.36]

- Fix duplicate "/zephyr" suffix in minimal template URL 

## [1.3.35]

- Update revision field (former tag field) to list both branches and tags
- Load revisions only when clicking the refresh button

## [1.3.34]

- Make packaging script cross-platform (use cross-env for NODE_ENV) to enable building .vsix on Windows

## [1.3.33]

- Fix Recognize PowerShell 7 (pwsh) and run commands correctly

## [1.3.32]

- Fix IAR ARM toolchain not being detected when using different terminal

## [1.3.31]

- Fix SPDX install not using the correct python
- Fix shield names not displaying correctly
- Fix SDK import by automatically creating the destination folder if it does not exist

## [1.3.30]

- Fix project creation and workspace import on MacOS
- Fix board detection using EXTRA_ZEPHYR_MODULES
- Improve debug using custom terminal

## [1.3.29]

- Fix build when no arguments or shields are provided when using custom terminal

## [1.3.28]

- Fix for workspace import using bash on windows
- Fix for west update, west boards etc using Cygwin on windows
- Add cmsis_6 to west manifest >=4.1.0

## [1.3.27]

- Fix path for files on windows

## [1.3.26]

- Update custom terminals (add spdx, change board, shields, etc.)
- Fix build directory name using custom terminals

## [1.3.25]

- Hotfix for git tags

## [1.3.24]

- Add partial support for custom terminals (Git Bash, CygWin, zsh, etc.) — applies to "Open Terminal" and "Build"
- Support for other features with custom terminals is still in progress
- Update host tools install script to prevent issues with puncover
- Fix for importing projects using "Import Zephyr Application"
- Fix west using powershell

## [1.3.23]

- Update host tools to support newer Zephyr versions

## [1.3.22]

- Add import option in "Create new application" tab
- Refractor IAR toolchain import messages

## [1.3.21]

- Optimize setting to prevent conflicts with CMake Tools
- Optimize Sysbuild run process
- Add new open terminal button from explorer
- Display PyOCD messages

## [1.3.20]

- Add "install python dependencies" button for west workspaces
- Add new setting to prevent conflicts with CMake Tools

## [1.3.19]

- Add support for IAR toolchain

## [1.3.18]

- Optimize debug using OpenOCD

## [1.3.17]

- Add sysbuild support
- Add build/debug/rebuild buttons directly from explorer
- Fix stm32h7x debug using OpenOCD

## [1.3.16]

- Fix for module-based custom board discovery
- Add support for module-based custom board discovery on multi-build

## [1.3.15]

- Refactor shield discovery to use native West command
- Fix shield edit button

## [1.3.14]

- Hotfix on Host tools installation

## [1.3.13]

- Added shield support

## [1.3.12]

- End legacy compatibility
- Fix argument / env vars definition

## [1.3.11]

- Fix debug tools download
- Fix debug server port attribute in gdb command
- Add driver install for USB to UART Bridge on ESP32 boards

## [1.3.10]

- Fix variable with empty space

## [1.3.9]

- Fix west command to search for boards folders

## [1.3.8]

- Fix debug shortcut
- Optimize debug tools installation
- Add "Read Docs" links
- Update style.css
- Update default settings.json to avoid CMake automatic scan

## [1.3.7]

- Set pristine default to auto for imported project
- Change file/directory dialog label

## [1.3.6]

- Set default GDB mode to program

## [1.3.5]

- Remove west additional argument for non-build commands

## [1.3.4]

- Open Debug Manager and remove notification when no existing launch configuration is found
- Fix project import quickpick flow and add error message
- Support GDB attach only

## [1.3.3]

- Fix project import quickpick

## [1.3.2]

- Fix access to debug manager
- Change OpenOCD version to Zephyr's
- Add SPDX support + Analysis tools

## [1.3.1]

- Restrict only one active configuration
- Update zephyr-workbench task arguments and config
- Enable run task by palette
- Set default value on debug manager
- Fix change board picker

## [1.3.0]

- Support multi-build configuration
  - Update display
  - Update debug dependency
  - Add converter for legacy projects
- Fix debug tools detection

## [1.2.8]

- Hotfix on Debut tools installation
- Add debug tools packs

## [1.2.7]

- Add "Harden Config" task
- Ask confirmation to reinstall host tools
- Add error message when project destination location does not exist
- Increase default gdb connection timeout
- Add Udev Rules as Debug tools
- Add "Build" and "Debug" into command palette

## [1.2.6]

- Add error messages on Debug Manager
- Fix project creation from sample (avoid copying .vscode and build folders)

## [1.2.5]

- Fix import application quick picks dialog
- Fix "Applications" auto-refresh
- Fix debug step and generated files into `build/.debug/<board_identifier>`
- Add Tutorials website hyperlink
- Change build pristine 'none' to 'never'

## [1.2.4]

- Support West args
- Fix Rebuild pristine command
- Add dynamic tasks.json task creation for backward compatibility

## [1.2.3]

- Fix wrong replace on debug-tools installation on Linux

## [1.2.2]

- Fix CMAKE variable overlap when not value is set

## [1.2.1]

- Fix application import process (issue on missing board identifier)
- Add remove application menu entry

## [1.2.0]

- Support some Zephyr Environment variables (ARCH_ROOT, SOC_ROOT... EXTRA_CONF_FILE, EXTRA_DTC_OVERLAY_FILE, EXTRA_ZEPHYR_MODULES)
- Improve board finder from west by supporting modules and BOARD_ROOT
- Fix MacOSX installation 
- Fix West Workspace tag detection
- Update other resources URLs

## [1.1.2]

- Revert fix on board selection

## [1.1.1]

- Fix MacOSX host tools installation
  - Add Error message when Homebrew is not found
  - Fix tools version detection

## [1.1.0]

- Auto detection of LinkServer

## [1.0.9]

- Support MacOSX in native
- Fix debug tools page stability

## [1.0.8]

- Add detection of debug tools version in the "Install Debug Tools" page
- Fix updating tools status after installation

## [1.0.7]

- Quickfix on SVD file support

## [1.0.6]

- Support PyOCD target auto install
- Fix venv reinstall and local venv usage

## [1.0.5]

- Support xtensa toolchain finder
- Fix puncover download and installation
- Parse more information on board definition

## [1.0.4]

- Fix Toolchain (GCC and GDB) finder (xtensa not supported yet)
- Add memory analysis tools (ram_report, rom_report, puncover)
- Update README.MD and add screenshots
  
## [1.0.3]

- Fix verify tools 
- Fix external/local virtual python environment
- Fix auto-complete project name

## [1.0.2]

- Fix windows version of the launch.json configuration
- Fix wrong "undefined" value for svdPath and Additional flags
- Auto-complete project name when creating application
- Auto-detect debug tool (OpenOCD and LinkServer) binary after installation
- Workaround to shutdown openocd after debug termination

## [1.0.1]

- Quickfix on west update to regenerate .west/config

## [1.0.0]

- Update host tools installation
- Update "Create Zephyr Application" webview
- Move pristine build option

## [0.1.5]

- Support manifest to initialize west workspace
- Add toolchain selection while creating SDK
- Fix build directory delete task
- Fix tasks.json fetch and project detection
- Improve UX with tooltip help

## [0.1.4]

- Add Debug Manager to generate launch.json
  - Support openocd, linkserver, jlink and pyocd runners
  - Autodetect debugger and runner binary in PATH
  - Generate west_wrapper script
- Fix project scanner
- Fix command generation

## [0.1.3]

- Update zinstaller
- Add terminal access from Application folder
- Improve UX messages

## [0.1.2]

- Fix "Build" button on status bar
- Add additional information when creating Application
- Add clean project choices
- Fix zephyr workbench project detection
- Fix initial .west/config setup for local west workspace

## [0.1.1]

- Get remote tags of west workspace
- Enable West Workspace change for Application
- Support user .venv on application level
- Fix on VSCode portable, settings paths

## [0.1.0]

- Enable Board change for Applications
- Improve UI/UX with more error notification
- Add setting to change Python Virtual Environment
- Add delete feature for Application, West Workspace and SDK

## [0.0.9]

- Remove custom Zephyr workbench manifest file
- Fix "Verify Host Tools" command
- Fix sample search directories
- Minor changes on "Other resources" icons and labels

## [0.0.8]

- Fix west configuration parsing
- Support west workspace topology
- Other resources

## [0.0.7]

- Fix STM32CubeProgrammer on Windows

## [0.0.6]

- Support Host tools commands
- Support Debugger binaries and probe drivers installation
- Support Debug with OpenOCD
- Fix SDK detection
- Fix SDK download and extraction on Windows
- Add better support of vscode-webview-toolkit

## [0.0.5]

- Major changes on settings and commands name 
- Support Pristine build option
- Support Clean command
- Support SDK import (remote or local)
- Support commands to configure project KConfig
- Support IntelliSense indexer on application project
- Add Build button
- Add command to reveal project in Explore or OS window
- Default tasks.json and settings.json for created or imported applications
- Fix terminal for Windows
- Shortcut menus added

## [0.0.4]

- Support VSCode Portable
- Allow Linux/Windows host tool installing into Portable folder
- Change extension label and properties to match VSCode practices
- Fix task commands with variables

## [0.0.3]

- Install required extension dependencies
- Support Build Task 
- Fix Windows host tool installation
- Fix SDK detection
- Fix error detection with application configuration is invalid

## [0.0.2]

- Support features on Windows

[2.0.0]: https://github.com/Ac6Embedded/vscode-zephyr-workbench/compare/v1.3.38...version-2
