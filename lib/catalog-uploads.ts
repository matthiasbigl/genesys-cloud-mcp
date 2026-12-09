// The file uploads Genesys serves on the apps host (https://apps.<region>/uploads/v2/...), which the
// published OpenAPI spec leaves out. lib/catalog.ts adds these to the generated catalog when it loads,
// so search and describe find them and a rebuild of catalog/ from the spec cannot drop them.
// The bridge (lib/genesys/request.ts) sends any /uploads/v2/ POST with a form, in execute_write only.

type UploadOperation = {
  operationId: string;
  method: "POST";
  path: string;
  summary: string;
  description: string;
  tags: string[];
  scopes: string[];
  readOnly: false;
  permissions?: { any?: string[]; all?: string[] };
};

const HOW =
  "A multipart upload to the apps host, not an /api/v2 operation: call it in execute_write with " +
  "`genesys.request({ method: \"POST\", path: PATH, form: { file: { filename, contentType, text | base64, field? }, fields: { ... } } })`. " +
  "file.text for text, file.base64 for binary; field names the file's form field (default file). At most 1 MB; no body. ";

function how(path: string): string {
  return HOW.replace("PATH", JSON.stringify(path));
}

export const UPLOAD_OPERATIONS: readonly UploadOperation[] = [
  {
    operationId: "postUploadsScripter",
    method: "POST",
    path: "/uploads/v2/scripter",
    summary: "Upload (import) a script file exported from Scripter",
    description:
      how("/uploads/v2/scripter") +
      'Example: form: { file: { filename: "script.json", contentType: "application/json", text: scriptJson }, fields: { scriptName: "My script", scriptIdToReplace: "<id, to overwrite an existing script>" } }. ' +
      "The file is what POST /api/v2/scripts/{scriptId}/export gives. Leave scriptIdToReplace out to create a new script.",
    tags: ["Scripts", "Uploads"],
    scopes: ["scripts"],
    readOnly: false,
    permissions: { any: ["scripter:script:add", "scripter:script:edit"] },
  },
  {
    operationId: "postUploadsContactlist",
    method: "POST",
    path: "/uploads/v2/contactlist",
    summary: "Upload contacts (CSV) into an outbound contact list",
    description:
      how("/uploads/v2/contactlist") +
      'Example: form: { file: { filename: "contacts.csv", contentType: "text/csv", text: csv }, fields: { id: contactListId, fileType: "contactlist", "contact-id-name": "<the CSV column that holds the contact id>" } }. ' +
      "The CSV columns must match the contact list's columns. Poll GET /api/v2/outbound/contactlists/{contactListId}/importstatus for progress.",
    tags: ["Outbound", "Uploads"],
    scopes: ["outbound"],
    readOnly: false,
    permissions: { any: ["outbound:contact:add"] },
  },
  {
    operationId: "postUploadsDnclist",
    method: "POST",
    path: "/uploads/v2/contactlist",
    summary: "Upload numbers or addresses (CSV) into an outbound DNC list",
    description:
      how("/uploads/v2/contactlist") +
      'DNC lists use the contact list upload with fileType dnclist. Example: form: { file: { filename: "dnc.csv", contentType: "text/csv", text: csv }, fields: { id: dncListId, fileType: "dnclist", phoneColumns: "<phone column>", emailColumns: "<email column>" } }. ' +
      "Poll GET /api/v2/outbound/dnclists/{dncListId}/importstatus for progress.",
    tags: ["Outbound", "Uploads"],
    scopes: ["outbound"],
    readOnly: false,
    permissions: { any: ["outbound:dncList:edit"] },
  },
  {
    operationId: "postUploadsPromptResource",
    method: "POST",
    path: "/uploads/v2/{promptResourceUploadPath}",
    summary: "Upload the audio (WAV) of an Architect user prompt resource",
    description:
      how("<the path of uploadUri>") +
      "GET /api/v2/architect/prompts/{promptId}/resources/{languageCode} gives uploadUri, an https://apps.<region>/uploads/v2/... address: pass its path as path and its query as query. " +
      'Example: form: { file: { filename: "prompt.wav", contentType: "audio/wav", base64: wavBase64 } }.',
    tags: ["Architect", "Uploads"],
    scopes: ["architect"],
    readOnly: false,
    permissions: { any: ["architect:userPrompt:edit"] },
  },
];
