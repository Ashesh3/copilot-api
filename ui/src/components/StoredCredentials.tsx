import { Badge } from "@astryxdesign/core/Badge"
import { Banner } from "@astryxdesign/core/Banner"
import { Button } from "@astryxdesign/core/Button"
import { Card } from "@astryxdesign/core/Card"
import { Selector } from "@astryxdesign/core/Selector"
import { HStack, VStack } from "@astryxdesign/core/Stack"
import { Heading, Text } from "@astryxdesign/core/Text"
import { TextInput } from "@astryxdesign/core/TextInput"
import { useState } from "react"

import {
  GEMINI_TRANSCRIPTION_MODEL,
  GROQ_TRANSCRIPTION_MODELS,
  TRANSCRIPTION_PROVIDERS,
  type TranscriptionProvider,
} from "../../../src/lib/transcription-models"
import { Trash2Icon } from "../icons"
import { api, get } from "../lib/api"
import { generateGatewayKey } from "../lib/gateway-creation"
import { useToast } from "../lib/toast"
import { transcriptionProviderNames } from "../lib/types"
import { useAsyncData } from "../lib/usePolling"
import { ConfirmButton } from "./common"
import { SecretInput } from "./SecretInput"
import { SecretValue } from "./SecretValue"

interface Credential {
  id: string
  label: string
  createdAt: number
  revokedAt: number | null
  maskedValue: string
}
interface KeyStatus {
  apiKeyConfigured: boolean
  maskedValue: string | null
}
interface TranscriptionSettings {
  provider: TranscriptionProvider
  groqModel: string
  groq: KeyStatus
  gemini: KeyStatus
  revision: number
}
const providers = TRANSCRIPTION_PROVIDERS.map((value) => ({
  value,
  label: transcriptionProviderNames[value],
}))
const groqModels = GROQ_TRANSCRIPTION_MODELS.map((value) => ({
  value,
  label: value,
}))
const geminiModels = [
  { value: GEMINI_TRANSCRIPTION_MODEL, label: GEMINI_TRANSCRIPTION_MODEL },
]
const root = "/dashboard/api/credentials"
const load = async () => {
  const [gateway, transcription] = await Promise.all([
    get<{ credentials: Array<Credential>; revision: number }>(
      `${root}/gateway`,
    ),
    get<TranscriptionSettings>(`${root}/transcription`),
  ])
  return {
    credentials: gateway.credentials,
    revision: gateway.revision,
    transcription,
  }
}
export function StoredCredentials({ onSaved }: { onSaved: () => void }) {
  const { data, error, loading, reload } = useAsyncData(load, [])
  const toast = useToast()
  const [label, setLabel] = useState("")
  const [credential, setCredential] = useState("")
  const [revealGeneration, setRevealGeneration] = useState(0)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<{
    provider: TranscriptionProvider
    apiKey: string
  }>()
  const [groqModel, setGroqModel] = useState<string>()
  const saved = data?.transcription
  const provider = draft?.provider ?? saved?.provider ?? "groq"
  const providerName = transcriptionProviderNames[provider]
  const key = saved?.[provider]
  const apiKey = draft?.apiKey ?? ""
  const model =
    provider === "gemini" ?
      GEMINI_TRANSCRIPTION_MODEL
    : (groqModel ?? saved?.groqModel ?? GROQ_TRANSCRIPTION_MODELS[0])
  const changed =
    provider !== saved?.provider
    || (provider === "groq" && model !== saved.groqModel)
    || Boolean(apiKey.trim())
  async function run(work: () => Promise<void>) {
    setBusy(true)
    try {
      await work()
    } catch (caught) {
      toast.error(
        caught instanceof Error ? caught.message : "Credential update failed",
      )
    } finally {
      setRevealGeneration((value) => value + 1)
      reload()
      setBusy(false)
    }
  }
  return (
    <>
      {error ?
        <Banner
          status="error"
          title="Could not load credentials"
          description={error.message}
        />
      : null}
      <Card className="settings-card">
        <VStack gap={3}>
          <HStack gap={2} wrap="wrap" vAlign="center">
            <Heading level={3}>Gateway credentials</Heading>
            {data ?
              <Badge
                variant="neutral"
                label={`${data.credentials.filter((key) => key.revokedAt === null).length} active`}
              />
            : null}
          </HStack>
          <Text type="supporting" color="secondary">
            Use these keys in API clients and dashboard sign-in. Add your own
            key or generate one, and reveal or copy stored keys whenever needed.
          </Text>
          <TextInput
            label="Key label"
            value={label}
            onChange={setLabel}
            placeholder="Laptop, automation…"
            width="100%"
          />
          <SecretInput
            label="Key"
            value={credential}
            onChange={setCredential}
            placeholder="Enter a custom API key"
            isDisabled={busy}
            isRequired
          />
          <HStack gap={2} wrap="wrap">
            <Button
              label="Generate"
              variant="secondary"
              isDisabled={busy}
              onClick={() => setCredential(generateGatewayKey())}
            />
            <Button
              label="Add key"
              variant="primary"
              isDisabled={busy || !data || !label.trim() || !credential.trim()}
              onClick={() =>
                void run(async () => {
                  await api(
                    "POST",
                    `${root}/gateway`,
                    { label, credential },
                    {
                      expectedRevision: data?.revision,
                    },
                  )
                  setLabel("")
                  setCredential("")
                  toast.success("Key added")
                })
              }
            />
          </HStack>
          <div className="settings-stored-keys">
            {data?.credentials
              .filter((key) => key.revokedAt === null)
              .map((key) => (
                <SecretValue
                  key={`${key.id}:${data.revision}:${revealGeneration}`}
                  label={key.label}
                  maskedValue={key.maskedValue}
                  revealPath={`${root}/gateway/${encodeURIComponent(key.id)}/reveal`}
                  actions={
                    <ConfirmButton
                      label={`Delete ${key.label}`}
                      isIconOnly
                      icon={<Trash2Icon />}
                      size="sm"
                      confirmActionLabel="Delete key"
                      confirmTitle="Delete gateway key"
                      confirmDescription="This permanently removes the key. API clients using it will lose access."
                      isDisabled={busy || data.credentials.length <= 1}
                      onConfirm={() =>
                        run(async () => {
                          await api(
                            "DELETE",
                            `${root}/gateway/${encodeURIComponent(key.id)}`,
                            undefined,
                            {
                              expectedRevision: data.revision,
                            },
                          )
                          toast.success("Key deleted")
                        })
                      }
                    />
                  }
                />
              ))}
          </div>
          {data?.credentials.length === 1 ?
            <Text type="supporting" color="secondary">
              Create a replacement before deleting your last gateway key.
            </Text>
          : null}
        </VStack>
      </Card>
      <Card className="settings-card">
        <VStack gap={3}>
          <Heading level={3}>Speech transcription</Heading>
          <Text type="supporting" color="secondary">
            Choose where to send audio for transcription. Switching providers
            keeps both saved keys and your Groq model.
          </Text>
          <Selector
            label="Transcription provider"
            options={providers}
            value={provider}
            onChange={(value) =>
              setDraft({ provider: value as TranscriptionProvider, apiKey: "" })
            }
            isDisabled={busy || loading || !saved}
            width="100%"
          />
          <Selector
            label="Transcription model"
            options={provider === "groq" ? groqModels : geminiModels}
            value={model}
            onChange={setGroqModel}
            isDisabled={busy || loading || !saved || provider === "gemini"}
            width="100%"
          />
          {saved && key?.maskedValue ?
            <SecretValue
              key={`${provider}:${saved.revision}:${revealGeneration}`}
              label={`Current ${providerName} key`}
              maskedValue={key.maskedValue}
              revealPath={`${root}/${provider}/reveal`}
              actions={
                <ConfirmButton
                  label={`Remove ${providerName} key`}
                  isIconOnly
                  icon={<Trash2Icon />}
                  size="sm"
                  isDisabled={busy || loading}
                  confirmTitle={`Remove ${providerName} key`}
                  confirmDescription={
                    provider === saved.provider ?
                      "Transcription will stop until you save a new key or switch providers."
                    : `You will need a new key to use ${providerName} for transcription.`
                  }
                  onConfirm={() =>
                    run(async () => {
                      await api(
                        "PUT",
                        `${root}/${provider}`,
                        { clearApiKey: true },
                        { expectedRevision: saved.revision },
                      )
                      setDraft({ provider, apiKey: "" })
                      toast.success(`${providerName} key removed`)
                      onSaved()
                    })
                  }
                />
              }
            />
          : null}
          <SecretInput
            key={provider}
            label={
              key?.apiKeyConfigured ?
                `Replacement ${providerName} API key`
              : `${providerName} API key`
            }
            value={apiKey}
            onChange={(value) => setDraft({ provider, apiKey: value })}
            isDisabled={busy || loading || !saved}
            isRequired={!key?.apiKeyConfigured}
            placeholder={
              key?.apiKeyConfigured ?
                "Leave blank to keep the saved key"
              : undefined
            }
          />
          <HStack gap={2} wrap="wrap">
            <Button
              label="Save transcription settings"
              variant="secondary"
              isDisabled={
                busy
                || loading
                || !saved
                || !changed
                || (!key?.apiKeyConfigured && !apiKey.trim())
              }
              onClick={() =>
                void run(async () => {
                  await api(
                    "PUT",
                    `${root}/transcription`,
                    { provider, model, apiKey: apiKey.trim() || undefined },
                    { expectedRevision: saved?.revision },
                  )
                  setDraft(undefined)
                  setGroqModel(undefined)
                  toast.success("Transcription settings saved")
                  onSaved()
                })
              }
            />
          </HStack>
        </VStack>
      </Card>
    </>
  )
}
