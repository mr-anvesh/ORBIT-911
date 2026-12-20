import {
  DomainError,
  ServiceTypeSchema,
  parseE164Phone,
  parseResponderId,
  parseUnitId,
  type E164PhoneNumber,
  type JurisdictionId,
  type ResponderId,
  type ServiceType,
  type UnitId,
} from '@orbit/contracts';
import {
  createOrbitMetadata,
  credentials,
  locationV1,
  type ChannelCredentials,
  type Metadata,
  type ServiceError,
} from '@orbit/proto';

export interface CandidateQuery {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly targetLat: number;
  readonly targetLng: number;
  readonly radiusMeters: number;
  readonly jurisdictionWide?: boolean;
  readonly limit: number;
  readonly maxStalenessSeconds: number;
  readonly correlationId?: string;
  readonly callerMetadata?: Metadata;
}

export interface CandidateUnit {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly phoneNumber: E164PhoneNumber;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly distanceMeters: number;
  readonly observedAt: string;
}

export interface CandidateFinder {
  findNearestFreeCandidates(query: CandidateQuery): Promise<CandidateUnit[]>;
}

export interface GrpcLocationCandidateFinderOptions {
  readonly address: string;
  readonly channelCredentials?: ChannelCredentials;
  readonly client?: Pick<locationV1.LocationServiceClient, 'findNearestFreeCandidates' | 'close'>;
}

function mapLocationCandidate(raw: locationV1.CandidateUnit): CandidateUnit | null {
  const parsedService = ServiceTypeSchema.safeParse(raw.serviceType);
  if (!parsedService.success) {
    return null;
  }

  try {
    return {
      responderId: parseResponderId(raw.responderId),
      unitId: parseUnitId(raw.unitId),
      phoneNumber: parseE164Phone(raw.phoneNumber),
      serviceType: parsedService.data,
      lat: raw.lat,
      lng: raw.lng,
      distanceMeters: raw.distanceMeters,
      observedAt: raw.observedAt,
    };
  } catch {
    return null;
  }
}

/**
 * gRPC client adapter calling `orbit.location.v1.LocationService/FindNearestFreeCandidates`.
 */
export class GrpcLocationCandidateFinder implements CandidateFinder {
  private readonly client: Pick<
    locationV1.LocationServiceClient,
    'findNearestFreeCandidates' | 'close'
  >;

  public constructor(options: GrpcLocationCandidateFinderOptions) {
    this.client =
      options.client ??
      new locationV1.LocationServiceClient(
        options.address,
        options.channelCredentials ?? credentials.createInsecure()
      );
  }

  public async findNearestFreeCandidates(query: CandidateQuery): Promise<CandidateUnit[]> {
    const metadata =
      query.callerMetadata !== undefined
        ? query.callerMetadata.clone()
        : query.correlationId !== undefined
          ? createOrbitMetadata({ correlationId: query.correlationId })
          : createOrbitMetadata({});

    const request: locationV1.FindCandidatesRequest = {
      jurisdictionId: query.jurisdictionId,
      serviceType: query.serviceType,
      targetLat: query.targetLat,
      targetLng: query.targetLng,
      ...(query.jurisdictionWide === true ? { jurisdictionWide: true } : {}),
      radiusMeters: query.radiusMeters,
      limit: query.limit,
      maxStalenessSeconds: query.maxStalenessSeconds,
    };

    const response = await new Promise<locationV1.FindCandidatesResponse>((resolve, reject) => {
      this.client.findNearestFreeCandidates(
        request,
        metadata,
        (error: ServiceError | null, res: locationV1.FindCandidatesResponse) => {
          if (error !== null) {
            reject(
              new DomainError({
                code: 'PROVIDER_UNAVAILABLE',
                message: `LocationService lookup failed: ${error.details || error.message}`,
                cause: error,
              })
            );
            return;
          }
          resolve(res);
        }
      );
    });

    const candidates: CandidateUnit[] = [];
    for (const raw of response.candidates) {
      const mapped = mapLocationCandidate(raw);
      if (mapped !== null) {
        candidates.push(mapped);
      }
    }
    return candidates;
  }

  public close(): void {
    this.client.close();
  }
}
