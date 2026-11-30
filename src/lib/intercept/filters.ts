import { RE2JS } from "re2js"

import type {
  InterceptAssistantConfig,
  InterceptAssistantPreset,
  InterceptConfig,
  InterceptDirection,
  InterceptFilterCondition,
  InterceptFilterConfig,
  InterceptPhase,
  InterceptPresetRule,
} from "./types"

import { applyPresetToAssistant } from "./items"
export interface InterceptMatchContext {
  phase: InterceptPhase
  path: string
  upstream: "copilot" | "custom"
  providerId?: string
  model?: string
  sessionId?: string
  headers: Record<string, string>
  requestBody: string
  responseBody?: string
}

export function directionMatchesPhase(
  direction: InterceptDirection,
  phase: InterceptPhase,
): boolean {
  if (direction === "both") return true
  return direction === phase
}

function getHeaderValue(
  headers: Record<string, string>,
  headerName: string | undefined,
): string {
  if (!headerName) return ""
  const target = headerName.trim().toLowerCase()
  if (!target) return ""
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value
  }
  return ""
}

function extractFieldValue(
  condition: InterceptFilterCondition,
  ctx: InterceptMatchContext,
): string {
  switch (condition.field) {
    case "sessionId": {
      return ctx.sessionId ?? ""
    }
    case "model": {
      return ctx.model ?? ""
    }
    case "path": {
      return ctx.path
    }
    case "upstream": {
      return ctx.providerId ? `${ctx.upstream}:${ctx.providerId}` : ctx.upstream
    }
    case "requestBody": {
      return ctx.requestBody
    }
    case "responseBody": {
      return ctx.responseBody ?? ""
    }
    case "header": {
      return getHeaderValue(ctx.headers, condition.headerName)
    }
    case "direction": {
      return ctx.phase
    }
    default: {
      return ""
    }
  }
}

// Conditions are recreated whenever the config changes, so keying by object
// compiles each pattern once per saved config.
const compiledPatterns = new WeakMap<InterceptFilterCondition, RE2JS | null>()

function compiledPattern(condition: InterceptFilterCondition): RE2JS | null {
  const cached = compiledPatterns.get(condition)
  if (cached !== undefined) return cached
  let pattern: RE2JS | null
  try {
    pattern = RE2JS.compile(
      condition.value,
      condition.caseSensitive === true ? 0 : RE2JS.CASE_INSENSITIVE,
    )
  } catch {
    pattern = null
  }
  compiledPatterns.set(condition, pattern)
  return pattern
}

export function evaluateFilterCondition(
  condition: InterceptFilterCondition,
  ctx: InterceptMatchContext,
): boolean {
  const actual = extractFieldValue(condition, ctx)
  const expected = condition.value
  const caseSensitive = condition.caseSensitive === true

  if (condition.operator === "regex") {
    if (!expected) return true
    return compiledPattern(condition)?.matcher(actual).find() ?? false
  }

  const lhs = caseSensitive ? actual : actual.toLowerCase()
  const rhs = caseSensitive ? expected : expected.toLowerCase()

  switch (condition.operator) {
    case "equals": {
      return lhs === rhs
    }
    case "not_equals": {
      return lhs !== rhs
    }
    case "contains": {
      return lhs.includes(rhs)
    }
    case "not_contains": {
      return !lhs.includes(rhs)
    }
    case "starts_with": {
      return lhs.startsWith(rhs)
    }
    default: {
      return false
    }
  }
}

export function matchesInterceptFilters(
  filters: InterceptFilterConfig,
  ctx: InterceptMatchContext,
): boolean {
  if (!filters.enabled) return true
  const active = filters.conditions.filter((c) => c.enabled)
  if (active.length === 0) return true

  if (filters.matchMode === "any") {
    return active.some((cond) => evaluateFilterCondition(cond, ctx))
  }
  return active.every((cond) => evaluateFilterCondition(cond, ctx))
}

/**
 * Evaluates a preset matching rule against `ctx`. A rule with no enabled
 * conditions matches everything (like filters with no active conditions).
 */
export function matchesPresetRule(
  rule: InterceptPresetRule,
  ctx: InterceptMatchContext,
): boolean {
  if (!rule.enabled) return false
  const active = rule.conditions.filter((c) => c.enabled)
  if (active.length === 0) return true
  if (rule.matchMode === "any") {
    return active.some((cond) => evaluateFilterCondition(cond, ctx))
  }
  return active.every((cond) => evaluateFilterCondition(cond, ctx))
}

/**
 * Resolves the effective AI Assist config for a held item:
 * 1. First enabled preset rule matching `ctx` whose presetId exists.
 * 2. Otherwise the currently active preset (if any).
 * 3. Otherwise `config.assistant` as-is.
 * Autopilot, enabled, autoRun, and message types always come from `config.assistant`.
 */
export function resolveAssistantForItem(
  config: InterceptConfig,
  ctx: InterceptMatchContext,
): {
  assistant: InterceptAssistantConfig
  preset?: InterceptAssistantPreset
} {
  const presets = config.assistantPresets ?? []
  const byId = new Map(presets.map((preset) => [preset.id, preset]))
  for (const rule of config.presetRules ?? []) {
    const preset = byId.get(rule.presetId)
    if (!preset) continue
    if (matchesPresetRule(rule, ctx)) {
      return {
        assistant: applyPresetToAssistant(config.assistant, preset),
        preset,
      }
    }
  }
  const active =
    config.activeAssistantPresetId ?
      byId.get(config.activeAssistantPresetId)
    : undefined
  if (active) {
    return {
      assistant: applyPresetToAssistant(config.assistant, active),
      preset: active,
    }
  }
  return { assistant: config.assistant }
}

export function shouldIntercept(
  config: InterceptConfig,
  ctx: InterceptMatchContext,
): boolean {
  if (!config.enabled) return false
  if (!directionMatchesPhase(config.direction, ctx.phase)) return false
  return matchesInterceptFilters(config.filters, ctx)
}

const RESPONSE_BODY_UNKNOWN: ReadonlySet<InterceptFilterCondition["field"]> =
  new Set(["responseBody"])

/**
 * Whether the filters could still match once the `undecided` fields are
 * known. `true` means "possibly": undecided conditions count as matching.
 */
export function filtersMayMatch(
  config: InterceptConfig,
  ctx: InterceptMatchContext,
  undecided: ReadonlySet<InterceptFilterCondition["field"]>,
): boolean {
  if (!config.enabled || !directionMatchesPhase(config.direction, ctx.phase)) {
    return false
  }
  const { filters } = config
  if (!filters.enabled) return true
  const active = filters.conditions.filter((condition) => condition.enabled)
  if (active.length === 0) return true
  const known = active.filter((condition) => !undecided.has(condition.field))
  if (filters.matchMode === "any") {
    return (
      known.length < active.length
      || known.some((condition) => evaluateFilterCondition(condition, ctx))
    )
  }
  return known.every((condition) => evaluateFilterCondition(condition, ctx))
}

/**
 * Decide from metadata alone whether a response could still be held, so that
 * streams which cannot match are returned before any body is read.
 * `true` means "possibly"; only body conditions remain undecided.
 */
export function responseMayMatch(
  config: InterceptConfig,
  ctx: InterceptMatchContext,
): boolean {
  return filtersMayMatch(config, ctx, RESPONSE_BODY_UNKNOWN)
}

/**
 * Whether metadata alone already confirms a response match, so its body
 * cannot change the outcome. False while a body condition is undecided.
 */
export function responseMatchConfirmed(
  config: InterceptConfig,
  ctx: InterceptMatchContext,
): boolean {
  if (!config.enabled || !directionMatchesPhase(config.direction, ctx.phase)) {
    return false
  }
  const { filters } = config
  if (!filters.enabled) return true
  const active = filters.conditions.filter((condition) => condition.enabled)
  if (active.length === 0) return true
  const known = active.filter((condition) => condition.field !== "responseBody")
  if (filters.matchMode === "any") {
    return known.some((condition) => evaluateFilterCondition(condition, ctx))
  }
  return (
    known.length === active.length
    && known.every((condition) => evaluateFilterCondition(condition, ctx))
  )
}

export function validateFilterRegex(pattern: string): string | null {
  if (!pattern) return null
  try {
    RE2JS.compile(pattern)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid regular expression"
  }
}
