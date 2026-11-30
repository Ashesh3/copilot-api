import { Button } from "@astryxdesign/core/Button"
import { Card } from "@astryxdesign/core/Card"
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl"
import { HStack, VStack } from "@astryxdesign/core/Stack"
import { Heading, Text } from "@astryxdesign/core/Text"
import { TextInput } from "@astryxdesign/core/TextInput"

import type {
  InterceptAssistantPreset,
  InterceptFilterConfig,
  InterceptPresetRule,
  InterceptTimeoutAction,
} from "../../../src/lib/intercept/types"

import { InterceptFiltersPanel } from "./InterceptFiltersPanel"
import { InterceptPresetRulesPanel } from "./InterceptPresetRulesPanel"

export interface InterceptRulesDraft {
  timeoutSeconds: string
  timeoutAction: InterceptTimeoutAction
  filters: InterceptFilterConfig
  presetRules: Array<InterceptPresetRule>
}

interface InterceptRulesViewProps {
  rules: InterceptRulesDraft
  presets: Array<InterceptAssistantPreset>
  dirty: boolean
  timeoutError: string | undefined
  isSaving: boolean
  onChange: (next: InterceptRulesDraft) => void
  onDiscard: () => void
  onSave: () => void
}

export function InterceptRulesView({
  rules,
  presets,
  dirty,
  timeoutError,
  isSaving,
  onChange,
  onDiscard,
  onSave,
}: InterceptRulesViewProps) {
  return (
    <div className="intercept-settings">
      <div className="intercept-settings-inner">
        <div className="intercept-settings-bar">
          <Text type="supporting">
            Choose what gets held, what happens when a held item waits too long,
            and which AI Assist preset runs for matching traffic.
          </Text>
          <HStack gap={2}>
            {dirty ?
              <Button label="Discard" variant="ghost" onClick={onDiscard} />
            : null}
            <Button
              label="Save rules"
              variant="primary"
              isLoading={isSaving}
              isDisabled={!dirty || timeoutError !== undefined}
              onClick={onSave}
            />
          </HStack>
        </div>

        <Card>
          <VStack gap={3}>
            <VStack gap={0.5}>
              <Heading level={3}>Hold timeout</Heading>
              <Text type="supporting">
                A held item resolves on its own after this long, so clients
                never wait forever.
              </Text>
            </VStack>
            <div className="intercept-hold-grid">
              <TextInput
                label="Timeout (seconds)"
                description="15 to 3600"
                width={200}
                value={rules.timeoutSeconds}
                status={
                  timeoutError ?
                    { type: "error", message: timeoutError }
                  : undefined
                }
                onChange={(timeoutSeconds) =>
                  onChange({ ...rules, timeoutSeconds })
                }
              />
              <div className="intercept-field-group">
                <Text type="label">When time runs out</Text>
                <Text type="supporting">Applies to every held item</Text>
                <SegmentedControl
                  label="When time runs out"
                  value={rules.timeoutAction}
                  onChange={(value) =>
                    onChange({
                      ...rules,
                      timeoutAction: value === "drop" ? "drop" : "forward",
                    })
                  }
                >
                  <SegmentedControlItem value="forward" label="Forward" />
                  <SegmentedControlItem value="drop" label="Drop" />
                </SegmentedControl>
              </div>
            </div>
          </VStack>
        </Card>

        <InterceptFiltersPanel
          filters={rules.filters}
          onChange={(filters) => onChange({ ...rules, filters })}
        />

        <InterceptPresetRulesPanel
          rules={rules.presetRules}
          presets={presets}
          onChange={(presetRules) => onChange({ ...rules, presetRules })}
        />
      </div>
    </div>
  )
}
