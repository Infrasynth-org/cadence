/**
 * Configurable browser-spec impact selection.
 *
 * A repo maps changed source paths to the spec areas that exercise them. Each
 * area contributes a small smoke set on pull requests; shared app files fall
 * back to the full suite. The selector is deliberately conservative: an
 * unknown path, a shared file, or an uncurated spec set runs everything.
 *
 * Configuration (all paths are repo-relative):
 *
 *   specDir            directory containing *.spec.ts             (required)
 *   relevantPaths      changed-path prefixes that can affect e2e  (default: parent of specDir)
 *   groups             { name: { paths, specs (globs), smoke (globs) } }
 *   crossSmoke         { exactPath: [spec names] } for shared routes/modules
 *   buildConfigPaths   build/tooling files that only need buildSmoke
 *   buildSmoke         spec globs run for build-config changes
 *   globalPaths        app shell/glue files that force the full suite
 *   fullEvents         CI events that always run the full suite (default: ["schedule"])
 *
 * Set `groups: {}` to stay in safe full-suite mode until the map is curated.
 */

function normalizeSlash(value) {
  return String(value).replace(/\\/g, "/");
}

function matchesPath(changed, rule) {
  const path = normalizeSlash(changed);
  const target = normalizeSlash(rule);
  return target.endsWith("/") ? path.startsWith(target) : path === target;
}

function matchesPattern(pattern, relativeSpec) {
  if (!pattern.includes("*")) return relativeSpec === pattern;
  const regex = new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return regex.test(relativeSpec);
}

function patternSpecs(pattern, availableRelative) {
  return availableRelative.filter((relative) => matchesPattern(pattern, relative));
}

/**
 * @param {object} config
 * @param {{ root?: string, readdir?: typeof import("node:fs").readdirSync }} [runtime]
 */
export function createE2eSelector(config = {}, runtime = {}) {
  const root = runtime.root ?? process.cwd();
  const readdir = runtime.readdir;
  if (!config.specDir) throw new Error("e2e impact config needs specDir");
  if (!readdir) throw new Error("e2e-impact needs a readdir implementation");

  const specDir = normalizeSlash(config.specDir).replace(/\/$/, "");
  const groups = config.groups ?? {};
  const crossSmoke = config.crossSmoke ?? {};
  const buildConfigPaths = config.buildConfigPaths ?? [];
  const buildSmoke = config.buildSmoke ?? [];
  const globalPaths = config.globalPaths ?? [];
  const relevantPaths = config.relevantPaths !== undefined
    ? config.relevantPaths
    : specDir.includes("/")
      ? [`${specDir.slice(0, specDir.lastIndexOf("/"))}/`]
      : [];
  const relevant = Array.isArray(relevantPaths) ? relevantPaths : [relevantPaths];

  function specNames() {
    const directory = `${root}/${specDir}`;
    return readdir(directory)
      .filter((name) => name.endsWith(".spec.ts"))
      .sort();
  }

  function allSpecs() {
    return specNames().map((name) => `${specDir}/${name}`);
  }

  function select(changedFiles, { full = false } = {}) {
    const available = allSpecs();
    if (full) return { full: true, specs: available, reason: "full run requested" };
    if (changedFiles === null) return { full: true, specs: available, reason: "no diff available" };

    const relevantChanges = relevant.length === 0
      ? changedFiles
      : changedFiles.filter((file) => relevant.some((rule) => matchesPath(file, rule)));
    if (relevantChanges.length === 0) return { full: false, specs: [], reason: "no e2e-relevant files changed" };

    const selected = new Set();
    let allSmoke = false;
    for (const file of relevantChanges) {
      if (buildConfigPaths.some((rule) => matchesPath(file, rule))) {
        allSmoke = true;
        continue;
      }
      if (globalPaths.some((rule) => matchesPath(file, rule))) {
        return { full: true, specs: available, reason: `${file} is shared by every spec` };
      }
      if (matchesPath(file, `${specDir}/`)) {
        if (file.endsWith(".spec.ts") && available.includes(file)) {
          selected.add(file);
        } else {
          return { full: true, specs: available, reason: `${file} is an e2e helper or fixture` };
        }
        continue;
      }
      // Exact paths and directory prefixes (trailing /) both work here.
      const crossMatch = Object.entries(crossSmoke).find(([rule]) => matchesPath(file, rule));
      if (crossMatch) {
        for (const name of crossMatch[1]) {
          if (available.includes(`${specDir}/${name}`)) selected.add(`${specDir}/${name}`);
        }
        continue;
      }
      let matched = false;
      for (const group of Object.values(groups)) {
        if ((group.paths ?? []).some((rule) => matchesPath(file, rule))) {
          for (const pattern of group.smoke ?? []) {
            for (const spec of patternSpecs(pattern, specNames())) selected.add(`${specDir}/${spec}`);
          }
          matched = true;
        }
      }
      if (!matched) {
        return { full: true, specs: available, reason: `${file} is not in the e2e impact map` };
      }
    }

    if (allSmoke) {
      if (buildSmoke.length === 0) {
        return { full: true, specs: available, reason: "build config changed and no build smoke set is configured" };
      }
      for (const pattern of buildSmoke) {
        for (const spec of patternSpecs(pattern, specNames())) selected.add(`${specDir}/${spec}`);
      }
    }
    if (selected.size === 0) return { full: false, specs: [], reason: "no spec matched the changed files" };
    return {
      full: false,
      specs: [...selected].sort(),
      reason: `${selected.size} smoke spec(s) for the changed areas`,
    };
  }

  function selfCheck() {
    const errors = [];
    const available = allSpecs();
    const relative = specNames();
    const assigned = new Set();
    if (config.flowSpec) {
      for (const spec of patternSpecs(config.flowSpec, relative)) assigned.add(spec);
    }
    for (const [name, group] of Object.entries(groups)) {
      for (const pattern of group.specs ?? []) {
        for (const spec of patternSpecs(pattern, relative)) assigned.add(spec);
        if (patternSpecs(pattern, relative).length === 0) errors.push(`group ${name}: pattern ${pattern} matches no spec`);
      }
      for (const pattern of group.smoke ?? []) {
        if (patternSpecs(pattern, relative).length === 0) errors.push(`group ${name}: smoke ${pattern} matches no spec`);
      }
    }
    for (const [changed, specs] of Object.entries(crossSmoke)) {
      for (const spec of specs) {
        if (!available.includes(`${specDir}/${spec}`)) errors.push(`crossSmoke ${changed}: unknown spec ${spec}`);
      }
    }
    for (const pattern of buildSmoke) {
      if (patternSpecs(pattern, relative).length === 0) errors.push(`buildSmoke ${pattern} matches no spec`);
    }
    if (available.length > 0 && (Object.keys(groups).length > 0 || config.flowSpec)) {
      const unassigned = relative.filter((spec) => !assigned.has(spec));
      if (unassigned.length) errors.push(`unassigned specs: ${unassigned.join(", ")}`);
    }
    // Boundary checks only for curated maps; they keep the smoke path honest.
    const firstBuild = buildConfigPaths[0];
    if (firstBuild && buildSmoke.length) {
      const result = select([firstBuild]);
      if (result.full || result.specs.length === 0) {
        errors.push(`build-config change ${firstBuild} must select the build smoke set, got: ${result.reason}`);
      }
    }
    const firstGlobal = globalPaths[0];
    if (firstGlobal) {
      const result = select([firstGlobal]);
      if (!result.full) errors.push(`shared path ${firstGlobal} must fall back to the full suite`);
    }
    return { ok: errors.length === 0, errors, specs: available.length, groups: Object.keys(groups).length };
  }

  return {
    specDir,
    allSpecs,
    select,
    selfCheck,
    specNames,
  };
}
