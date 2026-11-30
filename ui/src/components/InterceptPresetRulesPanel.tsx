import { Badge } from "@astryxdesign/core/Badge"
import { Button } from "@astryxdesign/core/Button"
import { Card } from "@astryxdesign/core/Card"
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@astryxdesign/core/SegmentedControl"
import { Selector } from "@astryxdesign/core/Selector"
import { HStack, VStack } from "@astryxdesign/core/Stack"
import { Switch } from "@astryxdesign/core/Switch"
import { Heading, Text } from "@astryxdesign/core/Text"
import { TextInput } from "@astryxdesign/core/TextInput"

import type {
  InterceptAssistantPreset,
  InterceptFilterCondition,
  InterceptFilterField,
  InterceptFilterOperator,
  InterceptPresetRule,
} from "../../../src/lib/intercept/types"

import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "../icons"
import { IconAction } from "./common"

interface InterceptPresetRulesPanelProps {
  rules: Array<InterceptPresetRule>
  presets: Array<InterceptAssistantPreset>
  onChange: (next: Array<InterceptPresetRule>) => void
}

const FIELD_OPTIONS: Array<{ label: string; value: InterceptFilterField }> = [
  { label: "Session ID", value: "sessionId" },
  { label: "Model", value: "model" },
  { label: "Request body", value: "requestBody" },
  { label: "Response body", value: "responseBody" },
  { label: "Endpoint path", value: "path" },
  { label: "Upstream", value: "upstream" },
  { label: "Header", value: "header" },
  { label: "Direction", value: "direction" },
]

const OPERATOR_OPTIONS: Array<{
  label: string
  value: InterceptFilterOperator
}> = [
  { label: "contains", value: "contains" },
  { label: "not contains", value: "not_contains" },
  { label: "equals", value: "equals" },
  { label: "not equals", value: "not_equals" },
  { label: "starts with", value: "starts_with" },
  { label: "matches regex", value: "regex" },
]

const VALUE_PLACEHOLDER: Record<InterceptFilterField, string> = {
  sessionId: "session id or substring",
  model: "claude-sonnet-4.6",
  requestBody: "substring or /regex/ in request",
  responseBody: "substring or /regex/ in response",
  path: "/v1/messages",
  upstream: "copilot or custom",
  header: "header value",
  direction: "request or response",
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

export function InterceptPresetRulesPanel({
  rules,
  presets,
  onChange,
}: InterceptPresetRulesPanelProps) {
  const presetOptions = presets.map((preset) => ({
    label: preset.name,
    value: preset.id,
  }))
  const presetNames = new Map(presets.map((p) => [p.id, p.name]))

  const updateRule = (id: string, patch: Partial<InterceptPresetRule>) => {
    onChange(
      rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    )
  }

  const moveRule = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= rules.length) return
    const next = [...rules]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    onChange(next)
  }

  const addRule = () => {
    const defaultPresetId = presets[0]?.id ?? ""
    onChange([
      ...rules,
      {
        id: makeId("preset-rule"),
        name: `Scenario ${rules.length + 1}`,
        enabled: true,
        matchMode: "all",
        conditions: [
          {
            id: makeId("cond"),
            enabled: true,
            field: "model",
            operator: "contains",
            value: "",
            caseSensitive: false,
          },
        ],
        presetId: defaultPresetId,
      },
    ])
  }

  const updateCondition = (
    ruleId: string,
    condId: string,
    patch: Partial<InterceptFilterCondition>,
  ) => {
    onChange(
      rules.map((rule) =>
        rule.id === ruleId ?
          {
            ...rule,
            conditions: rule.conditions.map((cond) =>
              cond.id === condId ? { ...cond, ...patch } : cond,
            ),
          }
        : rule,
      ),
    )
  }

  const addCondition = (ruleId: string) => {
    onChange(
      rules.map((rule) =>
        rule.id === ruleId ?
          {
            ...rule,
            conditions: [
              ...rule.conditions,
              {
                id: makeId("cond"),
                enabled: true,
                field: "model",
                operator: "contains",
                value: "",
                caseSensitive: false,
              },
            ],
          }
        : rule,
      ),
    )
  }

  const removeCondition = (ruleId: string, condId: string) => {
    onChange(
      rules.map((rule) =>
        rule.id === ruleId ?
          {
            ...rule,
            conditions: rule.conditions.filter((cond) => cond.id !== condId),
          }
        : rule,
      ),
    )
  }

  return (
    <Card>
      <VStack gap={3}>
        <div className="intercept-settings-bar">
          <VStack gap={0.5}>
            <Heading level={3}>AI Assist scenario rules</Heading>
            <Text type="supporting">
              Automatically pick a saved AI Assist preset when a held item
              matches. Evaluated top to bottom; the first matching rule wins,
              otherwise the active preset is used.
            </Text>
          </VStack>
          <Button
            label="Add scenario rule"
            size="sm"
            variant="secondary"
            icon={<PlusIcon />}
            isDisabled={presets.length === 0}
            onClick={addRule}
          />
        </div>

        {presets.length === 0 ?
          <Text type="supporting">
            Create at least one AI Assist preset in the AI Assist tab before
            adding scenario rules.
          </Text>
        : null}
        {presets.length > 0 && rules.length === 0 ?
          <Text type="supporting">
            No scenario rules yet. Add one to apply different AI Assist presets
            to specific models, sessions, endpoints, or payloads.
          </Text>
        : null}
        {presets.length > 0 && rules.length > 0 ?
          <VStack gap={3}>
            {rules.map((rule, index) => {
              const missingPreset =
                Boolean(rule.presetId) && !presetNames.has(rule.presetId)
              const options =
                missingPreset ?
                  [
                    {
                      label: `Missing preset (${rule.presetId})`,
                      value: rule.presetId,
                    },
                    ...presetOptions,
                  ]
                : presetOptions
              return (
                <div key={rule.id} className="intercept-preset-rule">
                  <div className="intercept-preset-rule-head">
                    <HStack gap={2} vAlign="center" wrap="wrap">
                      <Badge variant="neutral" label={`#${index + 1}`} />
                      <Switch
                        label="Rule on"
                        isLabelHidden
                        value={rule.enabled}
                        onChange={(enabled) => updateRule(rule.id, { enabled })}
                      />
                      <TextInput
                        label="Rule name"
                        isLabelHidden
                        size="sm"
                        width={200}
                        placeholder="Scenario name"
                        value={rule.name}
                        onChange={(name) => updateRule(rule.id, { name })}
                      />
                      <Selector
                        label="Apply preset"
                        isLabelHidden
                        size="sm"
                        placeholder="Choose preset"
                        value={rule.presetId || undefined}
                        options={options}
                        onChange={(presetId) =>
                          updateRule(rule.id, { presetId })
                        }
                      />
                    </HStack>
                    <HStack gap={1} vAlign="center">
                      <SegmentedControl
                        label="Rule match mode"
                        size="sm"
                        value={rule.matchMode}
                        onChange={(mode) =>
                          updateRule(rule.id, {
                            matchMode: mode === "any" ? "any" : "all",
                          })
                        }
                      >
                        <SegmentedControlItem value="all" label="All" />
                        <SegmentedControlItem value="any" label="Any" />
                      </SegmentedControl>
                      <IconAction
                        label="Move up"
                        icon={<ArrowUpIcon />}
                        isDisabled={index === 0}
                        onClick={() => moveRule(index, -1)}
                      />
                      <IconAction
                        label="Move down"
                        icon={<ArrowDownIcon />}
                        isDisabled={index === rules.length - 1}
                        onClick={() => moveRule(index, 1)}
                      />
                      <IconAction
                        label="Remove rule"
                        icon={<Trash2Icon />}
                        onClick={() =>
                          onChange(
                            rules.filter((entry) => entry.id !== rule.id),
                          )
                        }
                      />
                    </HStack>
                  </div>

                  {rule.conditions.length === 0 ?
                    <Text type="supporting">
                      No conditions — matches every held item.
                    </Text>
                  : <VStack gap={2}>
                      {rule.conditions.map((condition) => (
                        <div
                          key={condition.id}
                          className={
                            condition.field === "header" ?
                              "intercept-filter-row has-header"
                            : "intercept-filter-row"
                          }
                        >
                          <Switch
                            label="Condition on"
                            isLabelHidden
                            value={condition.enabled}
                            onChange={(enabled) =>
                              updateCondition(rule.id, condition.id, {
                                enabled,
                              })
                            }
                          />
                          <Selector
                            label="Field"
                            isLabelHidden
                            size="sm"
                            value={condition.field}
                            options={FIELD_OPTIONS}
                            onChange={(value) =>
                              updateCondition(rule.id, condition.id, {
                                field: value as InterceptFilterField,
                              })
                            }
                          />
                          {condition.field === "header" ?
                            <TextInput
                              className="intercept-mono-field"
                              label="Header name"
                              isLabelHidden
                              size="sm"
                              placeholder="x-session-id"
                              value={condition.headerName ?? ""}
                              onChange={(headerName) =>
                                updateCondition(rule.id, condition.id, {
                                  headerName,
                                })
                              }
                            />
                          : null}
                          <Selector
                            label="Operator"
                            isLabelHidden
                            size="sm"
                            value={condition.operator}
                            options={OPERATOR_OPTIONS}
                            onChange={(value) =>
                              updateCondition(rule.id, condition.id, {
                                operator: value as InterceptFilterOperator,
                              })
                            }
                          />
                          <TextInput
                            className="intercept-mono-field"
                            label="Value"
                            isLabelHidden
                            size="sm"
                            placeholder={VALUE_PLACEHOLDER[condition.field]}
                            value={condition.value}
                            onChange={(value) =>
                              updateCondition(rule.id, condition.id, { value })
                            }
                          />
                          <IconAction
                            label="Remove condition"
                            icon={<Trash2Icon />}
                            onClick={() =>
                              removeCondition(rule.id, condition.id)
                            }
                          />
                        </div>
                      ))}
                    </VStack>
                  }

                  <div>
                    <Button
                      label="Add condition"
                      size="sm"
                      variant="ghost"
                      icon={<PlusIcon />}
                      onClick={() => addCondition(rule.id)}
                    />
                  </div>
                </div>
              )
            })}
          </VStack>
        : null}
      </VStack>
    </Card>
  )
}
