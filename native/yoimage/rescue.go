package main

// The rescue algorithm, in the order that does the least harm to a failing drive:
//   1. copy    read in large blocks; on an error, note the block and jump ahead
//   2. copy    come back to what was skipped, in smaller blocks
//   3. trim    for each failed block, read sector by sector from both edges inward
//   4. scrape  read the middle of failed blocks sector by sector
//   5. retry   try the sectors that still fail again (optional)
// Easy data is taken first so that a drive that dies mid-way has already given up as much
// as possible. Every step is recorded in the map, so a stopped run can be resumed.

import (
	"context"
	"errors"
	"io"
	"time"
)

var ErrInterrupted = errors.New("interrupted")

type Progress struct {
	Phase                        string
	Pos                          int64
	Total, Rescued, Bad, Pending int64
	BytesPerSecond               float64
	Reads                        int64
}

type Rescuer struct {
	Src        io.ReaderAt
	Out        io.WriterAt
	Map        *Map
	Sector     int64
	Block      int64
	MinSkip    int64
	MaxSkip    int64
	Retries    int
	SaveMap    func() error
	SaveEvery  time.Duration
	OnProgress func(Progress)
	Ctx        context.Context

	buf      []byte
	reads    int64
	phase    string
	lastSave time.Time
	lastProg time.Time
	started  time.Time
	baseDone int64
}

func (r *Rescuer) check() error {
	if r.Ctx != nil && r.Ctx.Err() != nil {
		return ErrInterrupted
	}
	return nil
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// read tries to read [pos, pos+n). Whatever whole sectors came back are written out.
// It returns how many bytes at the start were good and whether the whole range was.
func (r *Rescuer) read(pos, n int64) (good int64, ok bool, err error) {
	r.reads++
	nn, rerr := r.Src.ReadAt(r.buf[:n], pos)
	whole := int64(nn) == n || (rerr == io.EOF && pos+int64(nn) == r.Map.Size)
	if whole {
		_, err = r.Out.WriteAt(r.buf[:nn], pos)
		return int64(nn), true, err
	}
	g := int64(nn) - int64(nn)%r.Sector
	if g > 0 {
		if _, err = r.Out.WriteAt(r.buf[:g], pos); err != nil {
			return 0, false, err
		}
		r.Map.SetRange(pos, g, Finished)
	}
	return g, false, nil
}

func (r *Rescuer) tick(force bool) error {
	now := time.Now()
	if r.SaveMap != nil && (force || now.Sub(r.lastSave) >= r.SaveEvery) {
		r.lastSave = now
		if err := r.SaveMap(); err != nil {
			return err
		}
	}
	if r.OnProgress != nil && (force || now.Sub(r.lastProg) >= 250*time.Millisecond) {
		r.lastProg = now
		done := r.Map.Total(Finished)
		rate := 0.0
		if el := now.Sub(r.started).Seconds(); el > 0.5 {
			rate = float64(done-r.baseDone) / el
		}
		r.OnProgress(Progress{
			Phase: r.phase, Pos: r.Map.CurPos, Total: r.Map.Size, Rescued: done,
			Bad:            r.Map.Total(Bad),
			Pending:        r.Map.Total(NonTried) + r.Map.Total(NonTrimmed) + r.Map.Total(NonScraped),
			BytesPerSecond: rate, Reads: r.reads,
		})
	}
	return nil
}

func (r *Rescuer) copyPass(block int64, skipping bool) error {
	from := int64(0)
	skip := r.MinSkip
	for {
		b, ok := r.Map.Next(NonTried, from)
		if !ok {
			return nil
		}
		cur, end := b.Pos, b.End()
		for cur < end {
			if err := r.check(); err != nil {
				return err
			}
			r.Map.CurPos = cur
			n := min64(block, end-cur)
			good, ok, err := r.read(cur, n)
			if err != nil {
				return err
			}
			if ok {
				r.Map.SetRange(cur, n, Finished)
				skip = r.MinSkip
			} else {
				r.Map.SetRange(cur+good, n-good, NonTrimmed)
				if skipping {
					s := min64(skip, end-(cur+n))
					cur += s // left untried; the next copy pass comes back to it
					skip = min64(skip*2, r.MaxSkip)
				}
			}
			cur += n
			if err := r.tick(false); err != nil {
				return err
			}
		}
		from = end
	}
}

func (r *Rescuer) chunkBefore(end, floor int64) int64 {
	n := r.Sector
	if end%r.Sector != 0 {
		n = end % r.Sector
	}
	return min64(n, end-floor)
}

func (r *Rescuer) trimPass() error {
	from := int64(0)
	for {
		b, ok := r.Map.Next(NonTrimmed, from)
		if !ok {
			return nil
		}
		from = b.End()
		cur, end := b.Pos, b.End()
		for cur < end { // forward from the start
			if err := r.check(); err != nil {
				return err
			}
			r.Map.CurPos = cur
			n := min64(r.Sector, end-cur)
			_, ok, err := r.read(cur, n)
			if err != nil {
				return err
			}
			if ok {
				r.Map.SetRange(cur, n, Finished)
				cur += n
			} else {
				r.Map.SetRange(cur, n, Bad)
				cur += n
				break
			}
		}
		for end > cur { // backward from the end
			if err := r.check(); err != nil {
				return err
			}
			n := r.chunkBefore(end, cur)
			_, ok, err := r.read(end-n, n)
			if err != nil {
				return err
			}
			if ok {
				r.Map.SetRange(end-n, n, Finished)
				end -= n
			} else {
				r.Map.SetRange(end-n, n, Bad)
				end -= n
				break
			}
		}
		if cur < end {
			r.Map.SetRange(cur, end-cur, NonScraped)
		}
		if err := r.tick(false); err != nil {
			return err
		}
	}
}

// sectorWalk reads every sector of blocks with status `from`; good sectors become Finished,
// and failures become `fail`.
func (r *Rescuer) sectorWalk(from, fail Status) error {
	at := int64(0)
	for {
		b, ok := r.Map.Next(from, at)
		if !ok {
			return nil
		}
		at = b.End()
		for cur := b.Pos; cur < b.End(); {
			if err := r.check(); err != nil {
				return err
			}
			r.Map.CurPos = cur
			n := min64(r.Sector, b.End()-cur)
			_, ok, err := r.read(cur, n)
			if err != nil {
				return err
			}
			if ok {
				r.Map.SetRange(cur, n, Finished)
			} else {
				r.Map.SetRange(cur, n, fail)
			}
			cur += n
			if err := r.tick(false); err != nil {
				return err
			}
		}
	}
}

func (r *Rescuer) Run() error {
	if r.Block < r.Sector {
		r.Block = r.Sector
	}
	if r.MinSkip < r.Sector {
		r.MinSkip = r.Sector
	}
	if r.MaxSkip < r.MinSkip {
		r.MaxSkip = r.MinSkip
	}
	if r.SaveEvery == 0 {
		r.SaveEvery = 30 * time.Second
	}
	r.buf = make([]byte, r.Block)
	r.started = time.Now()
	r.baseDone = r.Map.Total(Finished)
	steps := []struct {
		name string
		run  func() error
	}{
		{"copying", func() error { return r.copyPass(r.Block, true) }},
		{"copying skipped areas", func() error { return r.copyPass(min64(r.Block, max64(r.Sector, 64*1024)), false) }},
		{"trimming", r.trimPass},
		{"scraping", func() error { return r.sectorWalk(NonScraped, Bad) }},
	}
	for i := 1; i <= r.Retries; i++ {
		steps = append(steps, struct {
			name string
			run  func() error
		}{"retrying", func() error { return r.sectorWalk(Bad, Bad) }})
	}
	for n, s := range steps {
		r.phase = s.name
		r.Map.CurPass = n + 1
		if err := s.run(); err != nil {
			_ = r.tick(true)
			return err
		}
	}
	r.Map.CurStatus, r.Map.CurPos = Finished, r.Map.Size
	return r.tick(true)
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
