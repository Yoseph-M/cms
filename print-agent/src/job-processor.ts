import { logger } from './logger';
import { CMSApiClient } from './api-client';
import { printToWindowsPrinter } from './windows-printer';
import { PrintJob } from './types';

/**
 * Process a single print job
 */
export async function processPrintJob(
  job: PrintJob,
  apiClient: CMSApiClient
): Promise<void> {
  const { id, station, printerName, payloadBase64, attempts, maxAttempts } = job;

  logger.info({ 
    jobId: id, 
    station, 
    printerName, 
    attempt: attempts + 1,
    maxAttempts 
  }, 'Processing print job');

  // Attempt to print
  try {
    // Claim the job first
    const claimed = await apiClient.claimJob(id);
    
    if (!claimed) {
      logger.warn({ jobId: id }, 'Job was claimed by another agent, skipping');
      return;
    }

    const maxPayloadBytes = 1024 * 1024;
    const maxBase64Characters = Math.ceil(maxPayloadBytes / 3) * 4;
    if (typeof payloadBase64 !== 'string' || payloadBase64.length === 0 || payloadBase64.length > maxBase64Characters) {
      const error = 'Print payload must be between 1 byte and 1 MB';
      logger.error({ jobId: id, encodedLength: payloadBase64?.length ?? 0 }, error);
      await apiClient.ackJob(id, 'FAILED', error);
      return;
    }
    const rawData = Buffer.from(payloadBase64, 'base64');
    if (rawData.length === 0 || rawData.length > maxPayloadBytes) {
      const error = 'Print payload must be between 1 byte and 1 MB';
      logger.error({ jobId: id, dataSize: rawData.length }, error);
      await apiClient.ackJob(id, 'FAILED', error);
      return;
    }
    logger.debug({ jobId: id, dataSize: rawData.length }, 'Decoded print payload');

    if (!printerName) {
      const error = 'No printer name configured for this station';
      logger.error({ jobId: id, station }, error);
      await apiClient.ackJob(id, 'FAILED', error);
      return;
    }

    // Submit to the operating system's local printer queue.
    const result = await printToWindowsPrinter(printerName, rawData);

    if (result.success) {
      // Success - acknowledge as PRINTED
      await apiClient.ackJob(id, 'PRINTED');
      logger.info({ jobId: id, station, printerName }, '✓ Print job completed successfully');
    } else {
      // Printer error - acknowledge as FAILED
      await apiClient.ackJob(id, 'FAILED', result.error);
      logger.error({ jobId: id, station, printerName, error: result.error }, '✗ Print job failed');
    }
  } catch (err: any) {
    const error = err.message || 'Unknown error during print job processing';
    logger.error({ jobId: id, err }, 'Exception while processing print job');
    
    try {
      await apiClient.ackJob(id, 'FAILED', error);
    } catch (ackErr) {
      logger.error({ jobId: id, ackErr }, 'Failed to acknowledge job failure');
    }
  }
}

/**
 * Process all pending jobs for this agent's assigned station
 * Station is determined by the agent's authentication on the backend
 */
export async function processPendingJobs(
  apiClient: CMSApiClient
): Promise<void> {
  try {
    const jobs = await apiClient.getPendingJobs();
    
    if (jobs.length === 0) {
      logger.debug('No pending jobs');
      return;
    }

    logger.info({ count: jobs.length }, 'Found pending print jobs');

    // Process jobs sequentially to avoid overwhelming the printer
    for (const job of jobs) {
      await processPrintJob(job, apiClient);
    }
  } catch (err: any) {
    logger.error({ err: err.message }, 'Error checking pending jobs');
    throw err;
  }
}
