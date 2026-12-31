import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { Prisma, SportType } from '@prisma/client';

export interface GeoPoint {
  readonly lat: number;
  readonly lng: number;
}

export interface SpatialTournamentRow {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly sport: string;
  readonly status: string;
  readonly min_gti: number;
  readonly max_gti: number;
  readonly venue_name: string;
  readonly venue_lat: number;
  readonly venue_lng: number;
  readonly prize_pool: number;
  readonly distance_km: number;
  readonly registration_deadline: Date;
  readonly start_date: Date;
  readonly team_size: number;
  readonly max_teams: number;
}

export interface NearbyPage<T> {
  readonly data: readonly T[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

@Injectable()
export class PostgisSpatialRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Discovers tournaments within a given radius of a GPS point.
   * Uses PostGIS ST_DWithin for indexed spatial filtering.
   */
  async findTournamentsWithinRadius(
    point: GeoPoint,
    radiusKm: number,
    sport?: SportType,
    limit = 20,
    cursorId?: string,
  ): Promise<NearbyPage<SpatialTournamentRow>> {
    const radiusMeters = radiusKm * 1000;
    const sportFilter = sport ? Prisma.sql`AND t.sport = ${sport}::"SportType"` : Prisma.empty;
    const origin = Prisma.sql`ST_SetSRID(ST_MakePoint(${point.lng}, ${point.lat}), 4326)::geography`;
    const activeNearbyFilter = Prisma.sql`
      t.status = 'REGISTRATION_OPEN'
      AND t.registration_deadline >= NOW()
      AND t.location IS NOT NULL
      -- Matches functional GiST index idx_tournaments_location_geography_gist (20261105000000_init_postgis_schema).
      AND ST_DWithin(t.location::geography, ${origin}, ${radiusMeters}) ${sportFilter}
    `;
    const measuredSelect = Prisma.sql`
      SELECT t.id, COALESCE(NULLIF(t.name, ''), t.title, 'Tournament') AS name, t.title, t.sport, t.status,
        t.min_gti::float AS min_gti, t.max_gti::float AS max_gti, t.venue_name, t.venue_lat, t.venue_lng,
        t.prize_pool::float AS prize_pool, t.team_size, t.max_teams, t.registration_deadline, t.start_date,
        ST_Distance(t.location::geography, ${origin}) AS distance_m
      FROM tournaments t
      WHERE ${activeNearbyFilter}
    `;

    if (!cursorId) {
      const rows = await this.prisma.$queryRaw<SpatialTournamentRow[]>(Prisma.sql`
        WITH measured AS (${measuredSelect})
        SELECT id, name, title, sport, status, min_gti, max_gti, venue_name, venue_lat, venue_lng,
          prize_pool, team_size, max_teams, registration_deadline, start_date,
          distance_m / 1000.0 AS distance_km
        FROM measured
        ORDER BY distance_m ASC, id ASC
        LIMIT ${limit + 1}
      `);
      const has_more = rows.length > limit;
      const data = has_more ? rows.slice(0, limit) : rows;
      const next_cursor = has_more && data.length > 0 ? data[data.length - 1].id : null;
      return { data, next_cursor, has_more };
    }

    // Validate cursor and compare raw ST_Distance in meters inside one statement to avoid
    // JS float round-trip and / 1000.0 division variance on exact distance ties broken by UUID.
    const rows = await this.prisma.$queryRaw<
      Array<Partial<SpatialTournamentRow> & { readonly cursor_valid: boolean }>
    >(Prisma.sql`
      WITH cursor_point AS (
        SELECT t.id, ST_Distance(t.location::geography, ${origin}) AS distance_m
        FROM tournaments t
        WHERE t.id = ${cursorId}::uuid AND ${activeNearbyFilter}
      ),
      measured AS (${measuredSelect})
      SELECT
        (cp.id IS NOT NULL) AS cursor_valid,
        m.id, m.name, m.title, m.sport, m.status, m.min_gti, m.max_gti, m.venue_name, m.venue_lat, m.venue_lng,
        m.prize_pool, m.team_size, m.max_teams, m.registration_deadline, m.start_date,
        m.distance_m / 1000.0 AS distance_km
      FROM (SELECT 1) AS anchor
      LEFT JOIN cursor_point cp ON TRUE
      LEFT JOIN measured m ON (
        cp.id IS NOT NULL AND (
          m.distance_m > cp.distance_m
          OR (m.distance_m = cp.distance_m AND m.id > cp.id)
        )
      )
      ORDER BY m.distance_m ASC, m.id ASC
      LIMIT ${limit + 1}
    `);
    if (!rows[0]?.cursor_valid) {
      throw new BadRequestException('Cursor tournament is not in the current nearby search');
    }
    const candidates = rows.filter(
      (row): row is SpatialTournamentRow & { readonly cursor_valid: boolean } =>
        typeof row.id === 'string',
    );
    const has_more = candidates.length > limit;
    const data: SpatialTournamentRow[] = (has_more ? candidates.slice(0, limit) : candidates).map(
      ({ cursor_valid: _, ...row }) => row,
    );
    const next_cursor = has_more && data.length > 0 ? data[data.length - 1].id : null;
    return { data, next_cursor, has_more };
  }
}
