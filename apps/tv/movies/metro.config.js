/// <reference types="node" />
// Metro for Lar Movies on Apple TV. Expo's autolinking resolver maps `react-native` to the
// monorepo's hoisted iOS `react-native` instead of `npm:react-native-tvos`, so `app.json` disables
// `experiments.autolinkingModuleResolution` and this config deduplicates `react-native` plus every
// native/React singleton to this app's own `node_modules` tree.
const fs = require("node:fs");

const path = require("node:path");

const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

const appPackageJson = path.join(__dirname, "package.json");

const appNodeModules = path.join(__dirname, "node_modules");

/** @type {Record<string, string>} */
const extraNodeModules = { ...config.resolver.extraNodeModules };

for (const entry of fs.readdirSync(appNodeModules)) {
  if (entry.startsWith(".") || entry === "@lar-media") continue;

  const entryPath = path.join(appNodeModules, entry);

  if (entry.startsWith("@")) {
    for (const scoped of fs.readdirSync(entryPath)) {
      const fullName = `${entry}/${scoped}`;
      const fullPath = path.join(entryPath, scoped);

      extraNodeModules[fullName] = fs.realpathSync(fullPath);
    }

    continue;
  }

  extraNodeModules[entry] = fs.realpathSync(entryPath);
}

for (const transitive of [
  "expo-modules-core",
  "react-native-gesture-handler",
  "@react-navigation/core",
  "@react-navigation/native",
]) {
  const candidate = path.join(appNodeModules, transitive);

  if (fs.existsSync(candidate)) {
    extraNodeModules[transitive] = fs.realpathSync(candidate);
  }
}

/**
 * @param {string} moduleName
 * @returns {string | null}
 */
const packageNameOf = (moduleName) => {
  if (moduleName.startsWith(".") || path.isAbsolute(moduleName)) return null;

  if (moduleName.startsWith("@")) {
    const parts = moduleName.split("/");

    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }

  return moduleName.split("/")[0] ?? null;
};

const defaultResolveRequest = config.resolver.resolveRequest;

/** @type {NonNullable<typeof config.resolver.resolveRequest>} */
const resolveRequest = (context, moduleName, platform) => {
  const pkgName = packageNameOf(moduleName);

  const nextContext =
    pkgName !== null && Object.hasOwn(extraNodeModules, pkgName)
      ? { ...context, originModulePath: appPackageJson }
      : context;

  if (defaultResolveRequest !== undefined && defaultResolveRequest !== null) {
    return defaultResolveRequest(nextContext, moduleName, platform);
  }

  return nextContext.resolveRequest(nextContext, moduleName, platform);
};

config.resolver.extraNodeModules = extraNodeModules;

config.resolver.resolveRequest = resolveRequest;

module.exports = config;
