const XML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

/**
 * Escapes characters with special meaning in XML text nodes and quoted attributes.
 */
export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPE_MAP[char] ?? char);
}

export interface DispatchTwimlDetails {
  readonly classification: string;
  readonly severity: string;
  readonly summary: string;
  readonly location?: string | null;
  readonly serviceType?: string;
  readonly unitId?: string;
  readonly incidentId?: string;
}

/**
 * Builds an XML-safe TwiML voice dispatch payload with every interpolated value escaped.
 */
export function buildDispatchTwiml(details: DispatchTwimlDetails): string {
  const classification = escapeXml(details.classification);
  const severity = escapeXml(details.severity);
  const summary = escapeXml(details.summary);
  const rawLocation = details.location?.trim();
  const location = escapeXml(rawLocation && rawLocation.length > 0 ? rawLocation : 'Unknown');
  const servicePart =
    details.serviceType !== undefined ? ` Service: ${escapeXml(details.serviceType)}.` : '';
  const unitPart = details.unitId !== undefined ? ` Unit: ${escapeXml(details.unitId)}.` : '';
  const incidentPart =
    details.incidentId !== undefined ? ` Incident ID: ${escapeXml(details.incidentId)}.` : '';

  return [
    '<Response>',
    '  <Say voice="alice">',
    `    Emergency dispatch alert.${servicePart}${unitPart}${incidentPart}`,
    `    Classification: ${classification}.`,
    `    Severity: ${severity}.`,
    `    ${summary}.`,
    `    Location: ${location}.`,
    '    Please respond immediately.',
    '  </Say>',
    '  <Pause length="1"/>',
    '  <Say voice="alice">',
    `    Repeating. ${summary}.`,
    `    Location: ${location}.`,
    '  </Say>',
    '</Response>',
  ].join('\n');
}
