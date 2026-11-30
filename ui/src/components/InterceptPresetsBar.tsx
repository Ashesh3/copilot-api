import { Badge } from "@astryxdesign/core/Badge"
import { Button } from "@astryxdesign/core/Button"
import { Card } from "@astryxdesign/core/Card"
import { Selector } from "@astryxdesign/core/Selector"
import { HStack, VStack } from "@astryxdesign/core/Stack"
import { Heading, Text } from "@astryxdesign/core/Text"
import { TextInput } from "@astryxdesign/core/TextInput"
import { useState } from "react"

import type {
  InterceptAssistantConfig,
  InterceptAssistantPreset,
} from "../../../src/lib/intercept/types"

import { CopyIcon, PlusIcon, Trash2Icon } from "../icons"

const CUSTOM_VALUE = "__custom__"

export interface InterceptPresetsBarProps {
  assistant: InterceptAssistantConfig
  presets: Array<InterceptAssistantPreset>
  activePresetId: string | null
  onSelectPreset: (presetId: string | null) => void
  onSavePreset: (preset: InterceptAssistantPreset) => void
  onCreatePreset: (name: string) => void
  onDeletePreset: (presetId: string) => void
}

function presetMatchesAssistant(
  preset: InterceptAssistantPreset,
  assistant: InterceptAssistantConfig,
): boolean {
  return (
    preset.model === assistant.model
    && preset.reasoningEffort === assistant.reasoningEffort
    && preset.systemPrompt === assistant.systemPrompt
    && preset.instructionMode === assistant.instructionMode
    && preset.sharedInstruction === assistant.sharedInstruction
    && preset.requestInstruction === assistant.requestInstruction
    && preset.responseInstruction === assistant.responseInstruction
  )
}

export function InterceptPresetsBar({
  assistant,
  presets,
  activePresetId,
  onSelectPreset,
  onSavePreset,
  onCreatePreset,
  onDeletePreset,
}: InterceptPresetsBarProps) {
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState("")

  const activePreset =
    activePresetId ?
      presets.find((preset) => preset.id === activePresetId)
    : undefined
  const isModified =
    activePreset !== undefined
    && !presetMatchesAssistant(activePreset, assistant)

  const options = [
    { label: "Custom (no preset)", value: CUSTOM_VALUE },
    ...presets.map((preset) => ({
      label: preset.name,
      value: preset.id,
    })),
  ]

  const handleCreate = () => {
    const trimmed = newName.trim()
    if (!trimmed) return
    onCreatePreset(trimmed)
    setNewName("")
    setCreating(false)
  }

  const handleUpdateActive = () => {
    if (!activePreset) return
    onSavePreset({
      ...activePreset,
      model: assistant.model,
      reasoningEffort: assistant.reasoningEffort,
      systemPrompt: assistant.systemPrompt,
      instructionMode: assistant.instructionMode,
      sharedInstruction: assistant.sharedInstruction,
      requestInstruction: assistant.requestInstruction,
      responseInstruction: assistant.responseInstruction,
    })
  }

  const handleRename = () => {
    if (!activePreset) return
    const trimmed = renameValue.trim()
    if (!trimmed) return
    onSavePreset({ ...activePreset, name: trimmed })
    setRenaming(false)
  }

  return (
    <Card>
      <VStack gap={3}>
        <div className="intercept-settings-bar">
          <VStack gap={0.5}>
            <HStack gap={2} vAlign="center">
              <Heading level={3}>Presets</Heading>
              {isModified ?
                <Badge variant="neutral" label="Modified" />
              : null}
            </HStack>
            <Text type="supporting">
              Save model, reasoning effort, system prompt, and user message
              combinations as reusable scenarios. Switch active presets here or
              auto-apply them via Rules. Autopilot and message types stay
              global.
            </Text>
          </VStack>
        </div>

        <HStack gap={2} vAlign="center" wrap="wrap">
          <Selector
            label="Active preset"
            isLabelHidden
            width={260}
            value={activePreset ? activePreset.id : CUSTOM_VALUE}
            options={options}
            onChange={(value) => {
              setRenaming(false)
              onSelectPreset(value === CUSTOM_VALUE ? null : value)
            }}
          />
          {activePreset ?
            <>
              {isModified ?
                <Button
                  label="Update preset"
                  size="sm"
                  variant="secondary"
                  onClick={handleUpdateActive}
                />
              : null}
              <Button
                label="Rename"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setRenameValue(activePreset.name)
                  setRenaming(true)
                  setCreating(false)
                }}
              />
              <Button
                label="Duplicate"
                size="sm"
                variant="ghost"
                icon={<CopyIcon />}
                onClick={() => {
                  setNewName(`${activePreset.name} copy`)
                  setCreating(true)
                  setRenaming(false)
                }}
              />
              <Button
                label="Delete"
                size="sm"
                variant="ghost"
                icon={<Trash2Icon />}
                onClick={() => {
                  setRenaming(false)
                  onDeletePreset(activePreset.id)
                }}
              />
            </>
          : null}
          <Button
            label="Save as new preset"
            size="sm"
            variant="secondary"
            icon={<PlusIcon />}
            onClick={() => {
              setCreating(true)
              setRenaming(false)
            }}
          />
        </HStack>

        {creating ?
          <HStack gap={2} vAlign="center" wrap="wrap">
            <TextInput
              label="New preset name"
              isLabelHidden
              size="sm"
              width={260}
              placeholder="e.g. Strict sandbox reviewer"
              value={newName}
              onChange={setNewName}
            />
            <Button
              label="Save preset"
              size="sm"
              variant="primary"
              isDisabled={!newName.trim()}
              onClick={handleCreate}
            />
            <Button
              label="Cancel"
              size="sm"
              variant="ghost"
              onClick={() => {
                setCreating(false)
                setNewName("")
              }}
            />
          </HStack>
        : null}

        {renaming && activePreset ?
          <HStack gap={2} vAlign="center" wrap="wrap">
            <TextInput
              label="Rename preset"
              isLabelHidden
              size="sm"
              width={260}
              value={renameValue}
              onChange={setRenameValue}
            />
            <Button
              label="Apply name"
              size="sm"
              variant="primary"
              isDisabled={!renameValue.trim()}
              onClick={handleRename}
            />
            <Button
              label="Cancel"
              size="sm"
              variant="ghost"
              onClick={() => setRenaming(false)}
            />
          </HStack>
        : null}
      </VStack>
    </Card>
  )
}
