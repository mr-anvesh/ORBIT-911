import twilio from 'twilio';

function getTwilioClient() {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  
  if (!accountSid || !authToken) {
    return null;
  }
  
  return twilio(accountSid, authToken);
}

export async function placeDispatchCall(phoneNumber, emergencyDetails) {
  const isDemoMode = process.env.DEMO_MODE !== 'false';
  const fromNumber = process.env.TWILIO_PHONE_NUMBER;
  
  if (isDemoMode) {
    console.log(`[DEMO MODE] Would call ${phoneNumber} with message:`);
    console.log(`Emergency: ${emergencyDetails.summary}`);
    console.log(`Classification: ${emergencyDetails.classification}`);
    console.log(`Severity: ${emergencyDetails.severity}`);
    console.log(`Location: ${emergencyDetails.location || 'Unknown'}`);
    
    return {
      success: true,
      demo: true,
      sid: `DEMO_${Date.now()}`,
      to: phoneNumber,
      message: `Demo call logged to ${phoneNumber}`
    };
  }
  
  const client = getTwilioClient();
  if (!client) {
    throw new Error('Twilio credentials not configured');
  }
  
  const twimlMessage = `
    <Response>
      <Say voice="alice">
        Emergency dispatch alert. 
        Classification: ${emergencyDetails.classification}. 
        Severity: ${emergencyDetails.severity}. 
        ${emergencyDetails.summary}. 
        Location: ${emergencyDetails.location || 'Unknown'}. 
        Please respond immediately.
      </Say>
      <Pause length="1"/>
      <Say voice="alice">
        Repeating. ${emergencyDetails.summary}. 
        Location: ${emergencyDetails.location || 'Unknown'}.
      </Say>
    </Response>
  `.trim();
  
  try {
    const call = await client.calls.create({
      twiml: twimlMessage,
      to: phoneNumber,
      from: fromNumber,
    });
    
    return {
      success: true,
      demo: false,
      sid: call.sid,
      to: phoneNumber,
      status: call.status,
    };
  } catch (error) {
    console.error('Twilio call error:', error);
    throw error;
  }
}
