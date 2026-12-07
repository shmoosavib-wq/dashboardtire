import { Injectable } from '@nestjs/common';

const SOAP_NAMESPACE = 'http://webservice.smsrelay.armaghan.net/';
const SOAP_ACTION = `${SOAP_NAMESPACE}MessageRelay/sendMessageOneToManyRequest`;

function xml(value: string): string {
  return value.replace(/[<>&'\"]/g, (character) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  })[character]!);
}

function serviceEndpoint(): URL {
  const value = process.env.ARMAGHAN_SMS_ENDPOINT?.trim();
  if (!value) throw new Error('SMS_ENDPOINT_MISSING');
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('SMS_ENDPOINT_INVALID');
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error('SMS_ENDPOINT_MUST_USE_HTTPS');
  }
  if ([...endpoint.searchParams.keys()].some((key) => key.toLowerCase() !== 'wsdl')) {
    throw new Error('SMS_ENDPOINT_QUERY_INVALID');
  }
  endpoint.search = '';
  return endpoint;
}

@Injectable()
export class ArmaghanSmsClient {
  isConfigured(): boolean {
    return Boolean(
      process.env.ARMAGHAN_SMS_ENDPOINT?.trim()
      && process.env.ARMAGHAN_SMS_USERNAME
      && process.env.ARMAGHAN_SMS_PASSWORD
      && process.env.ARMAGHAN_SMS_ORIGINATOR?.trim(),
    );
  }

  async send(mobile: string, text: string): Promise<void> {
    const endpoint = serviceEndpoint();
    const username = process.env.ARMAGHAN_SMS_USERNAME;
    const password = process.env.ARMAGHAN_SMS_PASSWORD;
    const originator = process.env.ARMAGHAN_SMS_ORIGINATOR?.trim();
    if (!username || !password || !originator || !/^\d{4,20}$/.test(originator)) {
      throw new Error('SMS_CREDENTIALS_OR_ORIGINATOR_INVALID');
    }
    if (!/^09\d{9}$/.test(mobile)) throw new Error('SMS_DESTINATION_INVALID');

    const envelope = `<?xml version="1.0" encoding="utf-8"?>` +
      `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
      `<soap:Body><sendMessageOneToMany xmlns="${SOAP_NAMESPACE}">` +
      `<username xmlns="">${xml(username)}</username><password xmlns="">${xml(password)}</password>` +
      `<originator xmlns="">${xml(originator)}</originator><destination xmlns="">${xml(mobile)}</destination>` +
      `<content xmlns="">${xml(text)}</content></sendMessageOneToMany></soap:Body></soap:Envelope>`;

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'text/xml; charset=utf-8', SOAPAction: `"${SOAP_ACTION}"` },
        body: envelope,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error('SMS_NETWORK_OR_TIMEOUT');
    }
    if (!response.ok) throw new Error(`SMS_HTTP_${response.status}`);

    const result = await response.text();
    const errorCode = result.match(/<(?:[\w.-]+:)?errorCode(?:\s[^>]*)?>(-?\d+)<\/(?:[\w.-]+:)?errorCode\s*>/i)?.[1];
    if (errorCode === undefined) throw new Error('SMS_RESPONSE_INVALID');
    if (errorCode !== '0') throw new Error(`SMS_PROVIDER_${errorCode}`);
  }
}
