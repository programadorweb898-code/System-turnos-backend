import {
  OpenAICompatibleOnboardingProvider, OnboardingProviderUnavailableError, createOnboardingProvider
} from "./onboarding.provider.js";
const input = { draft: { name: "Negocio ficticio" }, history: [], message: "Cortes de 30 minutos" };
const config = { baseUrl:"https://example.com/v1", model:"mock-model", apiKey:"clave-ficticia" };

describe("Proveedor de configuración", () => {
  it("usa JSON, tiempo máximo, HTTPS y no sigue redirecciones, con fetch simulado", async () => {
    const output = {assistantMessage:"Indique horarios",draft:{name:"Negocio ficticio"}};
    const request = jest.fn(async () => new Response(JSON.stringify({
      choices:[{message:{content:JSON.stringify(output)}}]
    }))) as jest.Mock;
    const provider = new OpenAICompatibleOnboardingProvider(config, request as typeof fetch);
    await expect(provider.generate(input)).resolves.toEqual(output);
    const [url, options] = request.mock.calls[0];
    expect(url).toBe("https://example.com/v1/chat/completions");
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.headers.authorization).toBe("Bearer clave-ficticia");
    expect(options.body).not.toContain("clave-ficticia");
    expect(JSON.parse(options.body)).toMatchObject({ response_format:{type:"json_object"}, max_tokens:4000 });
  });

  it.each(["http://example.com", "https://user:pass@example.com", "https://example.com/v1?q=1"])(
    "rechaza base no segura: %s", baseUrl => {
      expect(() => new OpenAICompatibleOnboardingProvider({...config,baseUrl})).toThrow();
    }
  );

  it("filtra errores y tamaño de respuesta", async () => {
    for (const result of [
      new Response("error con datos privados", {status:500}),
      new Response("x".repeat(100001)),
      new Response(JSON.stringify({choices:[{message:{content:"no es JSON"}}]}))
    ]) {
      const request = jest.fn(async () => result);
      const provider = new OpenAICompatibleOnboardingProvider(config, request as typeof fetch);
      await expect(provider.generate(input)).rejects.toBeInstanceOf(OnboardingProviderUnavailableError);
    }
  });

  it("deshabilitado de forma predeterminada sin intentar red", async () => {
    const previous = process.env.ONBOARDING_AI_PROVIDER;
    delete process.env.ONBOARDING_AI_PROVIDER;
    try {
      await expect(createOnboardingProvider().generate(input)).rejects.toBeInstanceOf(OnboardingProviderUnavailableError);
    } finally {
      if (previous !== undefined) process.env.ONBOARDING_AI_PROVIDER = previous;
    }
  });
});
