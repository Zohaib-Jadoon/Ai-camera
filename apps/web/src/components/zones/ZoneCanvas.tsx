'use client';

import React, { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { Stage, Layer, Line, Circle, Image as KonvaImage, Text, Rect } from 'react-konva';
import useImage from 'use-image';
import type Konva from 'konva';

export type Point = [number, number]; // normalized [x, y] in 0..1

export interface ZonePolygon {
  id: string;
  name: string;
  rule_type: string;
  points: Point[];
  color: string;
}

interface Props {
  frameSrc: string | null;
  existingZones: ZonePolygon[];
  isDrawing: boolean;
  onZoneComplete: (points: Point[]) => void;
  onZoneUpdate?: (zoneId: string, points: Point[]) => void;
  drawColor?: string;
}

const RULE_COLORS: Record<string, string> = {
  intrusion: '#ef4444',
  loitering: '#f59e0b',
  line_crossing: '#8b5cf6',
  perimeter: '#06b6d4',
};

export function colorForRule(rule: string): string {
  return RULE_COLORS[rule] ?? '#3b82f6';
}

function dist(ax: number, ay: number, bx: number, by: number) {
  return Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2);
}

export default function ZoneCanvas({
  frameSrc,
  existingZones,
  isDrawing,
  onZoneComplete,
  onZoneUpdate,
  drawColor = '#22d3ee',
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 640, h: 360 });

  useEffect(() => {
    if (!containerRef.current) return;
    const ro = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      if (width > 0 && height > 0) {
        setSize({ w: Math.round(width), h: Math.round(height) });
      }
    });
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  const [bgImage] = useImage(frameSrc ?? '');

  const [draftPx, setDraftPx] = useState<{ x: number; y: number }[]>([]);
  const [cursorPx, setCursorPx] = useState<{ x: number; y: number } | null>(null);
  const [isClosed, setIsClosed] = useState(false);

  const visibleDraftPx = useMemo(() => (isDrawing ? draftPx : []), [isDrawing, draftPx]);
  const visibleCursorPx = isDrawing ? cursorPx : null;

  const toNorm = useCallback(
    (px: number, py: number): Point => [px / (size.w || 1), py / (size.h || 1)],
    [size],
  );

  const handleStageClick = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      if (!isDrawing || isClosed) return;

      const stage = e.target.getStage();
      const pos = stage?.getPointerPosition();
      if (!pos) return;

      if (visibleDraftPx.length >= 3) {
        const first = visibleDraftPx[0];
        if (dist(pos.x, pos.y, first.x, first.y) < 14) {
          const norm = visibleDraftPx.map((p) => toNorm(p.x, p.y));
          onZoneComplete(norm);
          setDraftPx([]);
          setCursorPx(null);
          setIsClosed(false);
          return;
        }
      }

      setDraftPx((prev) => [...prev, { x: pos.x, y: pos.y }]);
    },
    [isDrawing, isClosed, visibleDraftPx, toNorm, onZoneComplete],
  );

  const handleMouseMove = useCallback(
    (e: Konva.KonvaEventObject<MouseEvent>) => {
      if (!isDrawing || isClosed) return;
      const pos = e.target.getStage()?.getPointerPosition();
      if (pos) setCursorPx(pos);
    },
    [isDrawing, isClosed],
  );

  const handleVertexDrag = useCallback(
    (zoneId: string, normPoints: Point[], vertexIdx: number, e: Konva.KonvaEventObject<DragEvent>) => {
      if (!onZoneUpdate) return;
      const newPx = e.target.position();
      const updated: Point[] = normPoints.map((p, i) =>
        i === vertexIdx ? toNorm(newPx.x, newPx.y) : p,
      );
      onZoneUpdate(zoneId, updated);
    },
    [onZoneUpdate, toNorm],
  );

  const draftFlat = visibleDraftPx.flatMap((p) => [p.x, p.y]);
  const draftWithCursor =
    visibleCursorPx && visibleDraftPx.length > 0
      ? [...draftFlat, visibleCursorPx.x, visibleCursorPx.y]
      : draftFlat;

  const isNearFirst =
    visibleDraftPx.length >= 3 &&
    visibleCursorPx != null &&
    dist(visibleCursorPx.x, visibleCursorPx.y, visibleDraftPx[0].x, visibleDraftPx[0].y) < 14;

  const gridLinesX = Array.from({ length: 9 }, (_, idx) => ((idx + 1) / 10) * size.w);
  const gridLinesY = Array.from({ length: 5 }, (_, idx) => ((idx + 1) / 6) * size.h);

  return (
    <div ref={containerRef} className="w-full h-full min-h-[320px]">
      <Stage
        width={size.w}
        height={size.h}
        onClick={handleStageClick}
        onMouseMove={handleMouseMove}
        style={{ cursor: isDrawing ? 'crosshair' : 'default' }}
      >
        <Layer>
          {bgImage ? (
            <KonvaImage
              image={bgImage}
              width={size.w}
              height={size.h}
              listening={false}
            />
          ) : (
            <>
              <Rect x={0} y={0} width={size.w} height={size.h} fill="#070e1c" listening={false} />
              {gridLinesX.map((gx) => (
                <Line
                  key={`gx-${gx}`}
                  points={[gx, 0, gx, size.h]}
                  stroke="#1e293b"
                  strokeWidth={1}
                  dash={[4, 4]}
                  listening={false}
                />
              ))}
              {gridLinesY.map((gy) => (
                <Line
                  key={`gy-${gy}`}
                  points={[0, gy, size.w, gy]}
                  stroke="#1e293b"
                  strokeWidth={1}
                  dash={[4, 4]}
                  listening={false}
                />
              ))}
              <Text
                x={0}
                y={size.h - 24}
                width={size.w}
                text="Offline normalized canvas (0.0 – 1.0 coordinates)"
                fontSize={11}
                fill="#475569"
                align="center"
                listening={false}
              />
            </>
          )}

          {existingZones.map((zone) => {
            const flat = zone.points.flatMap(([nx, ny]) => [nx * size.w, ny * size.h]);
            return (
              <React.Fragment key={zone.id}>
                <Line
                  points={flat}
                  closed
                  fill={zone.color + '33'}
                  stroke={zone.color}
                  strokeWidth={2}
                  dash={[6, 3]}
                  listening={!!onZoneUpdate}
                />
                {zone.points.length > 0 && (() => {
                  const cx = (zone.points.reduce((s, [x]) => s + x, 0) / zone.points.length) * size.w;
                  const cy = (zone.points.reduce((s, [, y]) => s + y, 0) / zone.points.length) * size.h;
                  return (
                    <>
                      <Rect
                        x={cx - 30}
                        y={cy - 10}
                        width={60}
                        height={20}
                        fill="#00000080"
                        cornerRadius={4}
                        listening={false}
                      />
                      <Text
                        x={cx - 28}
                        y={cy - 7}
                        text={zone.name || zone.rule_type}
                        fontSize={11}
                        fontStyle="bold"
                        fill={zone.color}
                        listening={false}
                      />
                    </>
                  );
                })()}
                {onZoneUpdate && zone.points.map(([nx, ny], vi) => (
                  <Circle
                    key={vi}
                    x={nx * size.w}
                    y={ny * size.h}
                    radius={6}
                    fill={zone.color}
                    stroke="#fff"
                    strokeWidth={1.5}
                    draggable
                    onDragEnd={(e) => handleVertexDrag(zone.id, zone.points, vi, e)}
                  />
                ))}
              </React.Fragment>
            );
          })}

          {visibleDraftPx.length > 0 && (
            <>
              <Line
                points={draftWithCursor}
                stroke={drawColor}
                strokeWidth={2}
                lineCap="round"
                lineJoin="round"
                dash={[6, 4]}
                listening={false}
              />
              {visibleDraftPx.map((p, i) => (
                <Circle
                  key={i}
                  x={p.x}
                  y={p.y}
                  radius={i === 0 ? (isNearFirst ? 10 : 7) : 5}
                  fill={i === 0 ? (isNearFirst ? '#22d3ee' : drawColor) : drawColor}
                  stroke="#fff"
                  strokeWidth={1.5}
                  listening={false}
                  opacity={isNearFirst && i === 0 ? 1 : 0.9}
                />
              ))}
              {isNearFirst && (
                <Text
                  x={visibleDraftPx[0].x + 12}
                  y={visibleDraftPx[0].y - 18}
                  text="Close polygon"
                  fontSize={11}
                  fill="#22d3ee"
                  listening={false}
                />
              )}
            </>
          )}

          {isDrawing && visibleDraftPx.length === 0 && (
            <>
              <Rect x={0} y={0} width={size.w} height={32} fill="#00000066" listening={false} />
              <Text
                x={0}
                y={8}
                width={size.w}
                text="Click on the canvas to place zone vertices • Click first point to close"
                fontSize={12}
                fill="#22d3ee"
                align="center"
                listening={false}
              />
            </>
          )}
        </Layer>
      </Stage>
    </div>
  );
}
