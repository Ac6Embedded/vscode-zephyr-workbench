
export const ZEPHYR_DIRNAME = 'zephyr';
export const ZEPHYR_APP_FILENAME = 'zephyr.elf';
// Folder in a build configuration's build directory for the files generated
// to debug it (west wrapper, OpenOCD gdb.cfg).
export const ZEPHYR_WORKBENCH_DEBUG_DIRNAME = '.debug';

export const ZEPHYR_WORKBENCH_SETTING_SECTION_KEY = 'zephyr-workbench';

export const ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY = 'pathToEnvScript';
export const ZEPHYR_WORKBENCH_VENV_ACTIVATE_PATH_SETTING_KEY = 'venv.activatePath';
export const ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY = 'venv.path';
export const ZEPHYR_WORKBENCH_LIST_SDKS_SETTING_KEY = 'listSDKs';
export const ZEPHYR_WORKBENCH_LIST_IARS_SETTING_KEY = "listIARs";
export const ZEPHYR_WORKBENCH_LIST_ARM_GNU_TOOLCHAINS_SETTING_KEY = 'listArmGnuToolchains';
export const ZEPHYR_WORKBENCH_LIST_WEST_WORKSPACES_SETTING_KEY = 'listWestWorkspaces';
export const ZEPHYR_WORKBENCH_LIST_RUST_TOOLCHAINS_SETTING_KEY = 'listRustToolchains';

export const ZEPHYR_PROJECT_WEST_WORKSPACE_SETTING_KEY = 'westWorkspace';
export const ZEPHYR_PROJECT_BOARD_SETTING_KEY = 'board';
export const ZEPHYR_PROJECT_SDK_SETTING_KEY = 'sdk';
// Sentinel value for the per-app 'sdk' setting: use a globally installed SDK
// (auto-discovered by the build system, ZEPHYR_SDK_INSTALL_DIR is not set).
export const ZEPHYR_PROJECT_SDK_GLOBAL_VALUE = 'global';
export const ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY = "toolchain";
export const ZEPHYR_PROJECT_IAR_SETTING_KEY = "iar";
export const ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY = 'gnuarmemb';
export const ZEPHYR_PROJECT_RUST_SETTING_KEY = 'rust';
export const ZEPHYR_PROJECT_INTELLISENSE_PROVIDER_SETTING_KEY = 'intellisense.provider';
export const ZEPHYR_PROJECT_EXTRA_WEST_ARGS_SETTING_KEY = 'build.west-args';
export const ZEPHYR_WEST_WORKSPACE_APPLICATIONS_SETTING_KEY = 'westWorkspace.applications';
export const ZEPHYR_WEST_WORKSPACE_SELECTED_APPLICATION_SETTING_KEY = 'westWorkspace.selectedApplication';
export const ZEPHYR_WORKSPACE_APPLICATION_PATH_KEY = 'path';

export const ZEPHYR_ENV_SETTING_PREFIX_KEY = 'env';
export const ZEPHYR_BUILD_CONFIG_WEST_ARGS_SETTING_KEY = 'west-args';
export const ZEPHYR_BUILD_CONFIG_WEST_FLAGS_D_SETTING_KEY = 'west-flags';
export const ZEPHYR_BUILD_CONFIG_SYSBUILD_SETTING_KEY = 'sysbuild';
// Build configuration default runner key used to avoid prompting and run directly
export const ZEPHYR_BUILD_CONFIG_DEFAULT_RUNNER_SETTING_KEY = 'default-runner';
// Custom arguments passed to the runner (e.g. -p /dev/ttyX, --erase)
export const ZEPHYR_BUILD_CONFIG_CUSTOM_ARGS_SETTING_KEY = 'custom-args';

export const ZINSTALLER_MINIMUM_VERSION = '2.0';

// Documentation site. Build every docs link from these so the domain and base
// path live in one place. This module has no vscode import, so both the host
// and the bundled webviews can import it.
export const ZEPHYR_DOCS_SITE_URL = 'https://z-workbench.com';
export const ZEPHYR_DOCS_BASE_URL = `${ZEPHYR_DOCS_SITE_URL}/docs/documentation`;
