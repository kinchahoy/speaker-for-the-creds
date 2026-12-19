import { z } from "zod";
import { render } from "../../guest/extensions/bottle-pi-interface/prompts.ts";
import { definePlugin, ModelEntry, piModels, unique } from "../plugin.ts";

/**
 * Hosted model providers, each a speaker service that holds the provider's key. Pi's calls go to the model door as
 * `/hosted/<id>/...`, which sends them to `$SPEAKER_URL/<service>/...` with the agent's token; speaker adds the key and
 * audits. An agent needs its model's scope of the service: the model's calls only, not the provider's whole API.
 */
const Provider = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "a provider id uses lowercase letters, digits, and dashes"),
  service: z.string().regex(/^[a-zA-Z0-9_-]+$/, "a service id uses letters, digits, dashes, and underscores"),
  models: z.array(ModelEntry).min(1),
  // How Pi talks to it: OpenAI's chat completions (OpenRouter, OpenAI) or Anthropic's messages API (Claude).
  api: z.enum(["openai-completions", "anthropic-messages"]).default("openai-completions"),
  // When true, asks for `{ resource, action: "write", model }` (requires a `model` scope on the speaker resource).
  modelScoped: z.boolean().default(false),
});

export default definePlugin({
  schema: z
    .object({ providers: z.array(Provider).min(1) })
    .strict()
    .refine(({ providers }) => unique(providers.map(({ id }) => id)), "hosted provider ids must be unique")
    .refine(({ providers }) => providers.every(({ models }) => unique(models.map(({ id }) => id))), "a hosted provider repeats a model id"),
  create: ({ providers }) => {
    const providerOf = (model: string) => providers.find(({ id }) => model.startsWith(`${id}/`));
    return {
      models: {
        models: providers.flatMap((provider) =>
          provider.models.map(({ id, alias, label, contextWindow }) => ({
            id: `${provider.id}/${id}`,
            alias,
            label: `${label} (${provider.id})`,
            contextWindow,
          })),
        ),
        // Pi's key is a dummy: the model door puts the agent's token in its place.
        providers: (host) =>
          Object.fromEntries(
            providers.map(({ id, api, models }) => [id, { baseUrl: `http://${host}/hosted/${id}`, api, apiKey: "speaker-service", models: piModels(models) }]),
          ),
        route: (path, speaker) => {
          const provider = providers.find(({ id }) => path.startsWith(`/hosted/${id}/`));
          if (!provider) return undefined;
          const target = new URL(`/${provider.service}${path.slice(`/hosted/${provider.id}`.length)}`, speaker.url);
          // The agent token goes to speaker's origin only, and only under the provider's service (no `..` out of it).
          if (target.origin !== new URL(speaker.url).origin || !target.pathname.startsWith(`/${provider.service}/`))
            return { refuse: render("http-hosted-path", { id: provider.id }) };
          return { target, headers: { authorization: `Bearer ${speaker.agentToken}` } };
        },
        grants: (model) => {
          const provider = providerOf(model);
          if (!provider) return [];
          return provider.modelScoped
            ? [{ resource: provider.service, action: "write", model: model.slice(provider.id.length + 1) }]
            : [`${provider.service}.write`];
        },
        services: providers.map(({ service }) => service),
      },
    };
  },
});
