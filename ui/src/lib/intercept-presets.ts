import type {
  InterceptAssistantConfig,
  InterceptAssistantPreset,
  InterceptConfig,
  InterceptPresetRule,
} from "../../../src/lib/intercept/types"

/** Applies a saved preset's model, effort, and prompts onto `assistant`, keeping toggles & message types. */
export function applyPresetFields(
  assistant: InterceptAssistantConfig,
  preset: InterceptAssistantPreset,
): InterceptAssistantConfig {
  return {
    ...assistant,
    model: preset.model,
    reasoningEffort: preset.reasoningEffort,
    systemPrompt: preset.systemPrompt,
    instructionMode: preset.instructionMode,
    sharedInstruction: preset.sharedInstruction,
    requestInstruction: preset.requestInstruction,
    responseInstruction: preset.responseInstruction,
  }
}

export function buildNewPreset(
  name: string,
  assistant: InterceptAssistantConfig,
): InterceptAssistantPreset {
  return {
    id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    model: assistant.model,
    reasoningEffort: assistant.reasoningEffort,
    systemPrompt: assistant.systemPrompt,
    instructionMode: assistant.instructionMode,
    sharedInstruction: assistant.sharedInstruction,
    requestInstruction: assistant.requestInstruction,
    responseInstruction: assistant.responseInstruction,
  }
}

export function buildPresetDeletePatch(
  config: InterceptConfig,
  presetId: string,
): {
  assistantPresets: Array<InterceptAssistantPreset>
  activeAssistantPresetId: string | null
  presetRules: Array<InterceptPresetRule>
} {
  const presets = config.assistantPresets ?? []
  const activePresetId = config.activeAssistantPresetId ?? null
  return {
    assistantPresets: presets.filter((entry) => entry.id !== presetId),
    activeAssistantPresetId:
      activePresetId === presetId ? null : activePresetId,
    presetRules: (config.presetRules ?? []).filter(
      (rule) => rule.presetId !== presetId,
    ),
  }
}
