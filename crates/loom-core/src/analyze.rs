//! Derived channels. Supports identifiers, numbers, arithmetic (`+ - * / % ^`),
//! comparisons (`> >= < <= == !=`), logic (`&& || !`), parentheses, stateless math
//! functions (`abs`, `sqrt`, `pow`, `min`, `max`, `avg`, `clamp`, `round`, `floor`,
//! `ceil`, `sign`, `sin`, `cos`, `tan`, `atan2`, `exp`, `ln`, `log10`, `hypot`,
//! `if`, `bit`), and stateful signal operators (`lp`, `sma`, `delta`, `deriv`, `integ`,
//! `rotary`, `unwrap`, `count`, `held`, `debounce`, `hyst`, `latch`, `rising`, `falling`).

use crate::error::{Error, Result};
use std::collections::VecDeque;

const MAX_SMA_WINDOW: usize = 1024;

/// An expression with its signal names resolved to indices: variable `i` is
/// `dependencies()[i]`.
#[derive(Debug, Clone)]
pub struct Compiled {
    root: Node,
    names: Vec<String>,
    state_slots: usize,
    full_history: bool,
}

/// Per-evaluation memory for stateful operators (`lp`, `sma`, `delta`, `deriv`, `integ`,
/// `rotary`, `unwrap`, `count`, `held`, `debounce`, `hyst`, `latch`, `rising`, `falling`).
#[derive(Debug, Default, Clone)]
pub struct EvalState {
    slots: Vec<SlotState>,
}

#[derive(Debug, Clone)]
enum SlotState {
    Empty,
    Lp(f64),
    Sma {
        buf: VecDeque<f64>,
        sum: f64,
    },
    Delta(f64),
    Deriv {
        prev_t: u64,
        prev_x: f64,
        last_rate: f64,
    },
    Integ {
        prev_t: u64,
        prev_x: f64,
        acc: f64,
    },
    Rotary {
        prev_count: f64,
        acc: f64,
    },
    Unwrap {
        prev_raw: f64,
        acc: f64,
    },
    Count {
        prev_high: bool,
        total: f64,
    },
    Held {
        active_since_us: Option<u64>,
    },
    Debounce {
        output: bool,
        pending_since_us: Option<u64>,
    },
    Hyst(bool),
    Latch(bool),
    Edge(bool),
}

#[derive(Debug, Clone)]
enum Node {
    Num(f64),
    Var(usize),
    Neg(Box<Node>),
    Not(Box<Node>),
    Unary(UnaryFn, Box<Node>),
    Binary(BinOp, Box<Node>, Box<Node>),
    Variadic(VariadicFn, Vec<Node>),
    Clamp(Box<Node>, Box<Node>, Box<Node>),
    If(Box<Node>, Box<Node>, Box<Node>),
    Lp {
        inner: Box<Node>,
        alpha: f64,
        slot: usize,
    },
    Sma {
        inner: Box<Node>,
        window: usize,
        slot: usize,
    },
    Delta {
        inner: Box<Node>,
        slot: usize,
    },
    Deriv {
        inner: Box<Node>,
        slot: usize,
    },
    Integ {
        inner: Box<Node>,
        slot: usize,
    },
    Rotary {
        clicks: Box<Node>,
        dir: Box<Node>,
        count: Box<Node>,
        sts: Box<Node>,
        cw: f64,
        ccw: f64,
        step: f64,
        init: f64,
        slot: usize,
    },
    Unwrap {
        inner: Box<Node>,
        modulus: f64,
        slot: usize,
    },
    Count {
        cond: Box<Node>,
        reset: Option<Box<Node>>,
        slot: usize,
    },
    Held {
        cond: Box<Node>,
        slot: usize,
    },
    Debounce {
        cond: Box<Node>,
        sec: f64,
        slot: usize,
    },
    Hyst {
        inner: Box<Node>,
        lo: f64,
        hi: f64,
        slot: usize,
    },
    Latch {
        set: Box<Node>,
        reset: Box<Node>,
        slot: usize,
    },
    Edge {
        cond: Box<Node>,
        rising: bool,
        slot: usize,
    },
    Bit {
        inner: Box<Node>,
        shift: u32,
        width: u32,
    },
}

#[derive(Debug, Clone, Copy)]
enum UnaryFn {
    Abs,
    Sqrt,
    Round,
    Floor,
    Ceil,
    Sign,
    Sin,
    Cos,
    Tan,
    Exp,
    Ln,
    Log10,
}

#[derive(Debug, Clone, Copy)]
enum VariadicFn {
    Min,
    Max,
    Avg,
}

#[derive(Debug, Clone, Copy)]
enum BinOp {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    Pow,
    Atan2,
    Hypot,
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
    And,
    Or,
}

pub fn compile(expr: &str) -> Result<Compiled> {
    let mut parser = Parser {
        bytes: expr.as_bytes(),
        pos: 0,
        names: Vec::new(),
        state_slots: 0,
        full_history: false,
    };
    let root = parser.parse_or()?;
    parser.skip();
    if parser.pos != parser.bytes.len() {
        return Err(Error::invalid(format!(
            "could not parse the rest of '{expr}'"
        )));
    }
    Ok(Compiled {
        root,
        names: parser.names,
        state_slots: parser.state_slots,
        full_history: parser.full_history,
    })
}

impl Compiled {
    /// Signal names in order of first use.
    pub fn dependencies(&self) -> &[String] {
        &self.names
    }

    /// True when the expression holds cumulative or latching state that should be replayed from
    /// the start of the recording (`rotary`, `unwrap`, `count`, `held`, `debounce`, `hyst`,
    /// `latch`) so zoomed windows keep the true state.
    pub fn needs_full_history(&self) -> bool {
        self.full_history
    }

    /// Evaluate one sample at timestamp `t_us`. `vars[i]` is the value of
    /// `dependencies()[i]`. A non-finite result, such as a division by zero, is
    /// `None`: that sample is a gap in the channel, not an error for the whole query.
    pub fn eval_at(&self, t_us: u64, vars: &[f64], state: &mut EvalState) -> Option<f64> {
        if state.slots.len() < self.state_slots {
            state.slots.resize(self.state_slots, SlotState::Empty);
        }
        let value = self.root.eval(t_us, vars, &mut state.slots);
        value.is_finite().then_some(value)
    }

    /// Evaluate one sample without a timestamp, keeping `lp` state in `lp_state`.
    #[cfg(test)]
    pub fn eval(&self, vars: &[f64], lp_state: &mut Vec<f64>) -> Option<f64> {
        let mut state = EvalState {
            slots: lp_state.iter().map(|&v| SlotState::Lp(v)).collect(),
        };
        let out = self.eval_at(0, vars, &mut state);
        lp_state.clear();
        for slot in state.slots {
            if let SlotState::Lp(v) = slot {
                lp_state.push(v);
            }
        }
        out
    }

    /// Evaluate over time-sorted dependency series, `inputs[i]` being the
    /// points of `dependencies()[i]`. Each series holds its last value, and a
    /// sample is produced at every timestamp of any input once all of them
    /// have a value.
    pub fn eval_series(&self, inputs: &[&[(u64, f64)]]) -> Vec<(u64, f64)> {
        debug_assert_eq!(inputs.len(), self.names.len());
        let mut cursors = vec![0usize; inputs.len()];
        let mut vars = vec![0.0; inputs.len()];
        let mut held = 0usize;
        let mut state = EvalState::default();
        let mut points = Vec::new();
        while let Some(t) = inputs
            .iter()
            .zip(&cursors)
            .filter_map(|(points, cursor)| points.get(*cursor).map(|(t, _)| *t))
            .min()
        {
            for ((points, cursor), var) in inputs.iter().zip(&mut cursors).zip(&mut vars) {
                while let Some(&(_, value)) = points.get(*cursor).filter(|(stamp, _)| *stamp <= t) {
                    if *cursor == 0 {
                        held += 1;
                    }
                    *var = value;
                    *cursor += 1;
                }
            }
            if held == inputs.len() {
                if let Some(value) = self.eval_at(t, &vars, &mut state) {
                    points.push((t, value));
                }
            }
        }
        points
    }
}

impl Node {
    fn eval(&self, t_us: u64, vars: &[f64], slots: &mut [SlotState]) -> f64 {
        match self {
            Node::Num(value) => *value,
            Node::Var(index) => vars[*index],
            Node::Neg(inner) => -inner.eval(t_us, vars, slots),
            Node::Not(inner) => {
                let v = inner.eval(t_us, vars, slots);
                if !v.is_finite() {
                    return f64::NAN;
                }
                if v == 0.0 {
                    1.0
                } else {
                    0.0
                }
            }
            Node::Unary(func, inner) => {
                let x = inner.eval(t_us, vars, slots);
                match func {
                    UnaryFn::Abs => x.abs(),
                    UnaryFn::Sqrt => x.sqrt(),
                    UnaryFn::Round => x.round(),
                    UnaryFn::Floor => x.floor(),
                    UnaryFn::Ceil => x.ceil(),
                    UnaryFn::Sign => {
                        if !x.is_finite() {
                            f64::NAN
                        } else if x > 0.0 {
                            1.0
                        } else if x < 0.0 {
                            -1.0
                        } else {
                            0.0
                        }
                    }
                    UnaryFn::Sin => x.sin(),
                    UnaryFn::Cos => x.cos(),
                    UnaryFn::Tan => x.tan(),
                    UnaryFn::Exp => x.exp(),
                    UnaryFn::Ln => x.ln(),
                    UnaryFn::Log10 => x.log10(),
                }
            }
            Node::Binary(op, left, right) => {
                let a = left.eval(t_us, vars, slots);
                let b = right.eval(t_us, vars, slots);
                match op {
                    BinOp::Add => a + b,
                    BinOp::Sub => a - b,
                    BinOp::Mul => a * b,
                    BinOp::Div => a / b,
                    BinOp::Rem => a % b,
                    BinOp::Pow => a.powf(b),
                    BinOp::Atan2 => a.atan2(b),
                    BinOp::Hypot => a.hypot(b),
                    BinOp::Lt => cmp_num(a, b, |x, y| x < y),
                    BinOp::Le => cmp_num(a, b, |x, y| x <= y),
                    BinOp::Gt => cmp_num(a, b, |x, y| x > y),
                    BinOp::Ge => cmp_num(a, b, |x, y| x >= y),
                    BinOp::Eq => cmp_num(a, b, |x, y| (x - y).abs() <= 1e-12),
                    BinOp::Ne => cmp_num(a, b, |x, y| (x - y).abs() > 1e-12),
                    BinOp::And => {
                        if !a.is_finite() || !b.is_finite() {
                            f64::NAN
                        } else if a != 0.0 && b != 0.0 {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    BinOp::Or => {
                        if !a.is_finite() || !b.is_finite() {
                            f64::NAN
                        } else if a != 0.0 || b != 0.0 {
                            1.0
                        } else {
                            0.0
                        }
                    }
                }
            }
            Node::Variadic(func, args) => {
                let mut acc = args[0].eval(t_us, vars, slots);
                if !acc.is_finite() {
                    return f64::NAN;
                }
                for arg in &args[1..] {
                    let v = arg.eval(t_us, vars, slots);
                    if !v.is_finite() {
                        return f64::NAN;
                    }
                    match func {
                        VariadicFn::Min => acc = acc.min(v),
                        VariadicFn::Max => acc = acc.max(v),
                        VariadicFn::Avg => acc += v,
                    }
                }
                match func {
                    VariadicFn::Avg => acc / args.len() as f64,
                    VariadicFn::Min | VariadicFn::Max => acc,
                }
            }
            Node::Clamp(val, lo, hi) => {
                let x = val.eval(t_us, vars, slots);
                let min = lo.eval(t_us, vars, slots);
                let max = hi.eval(t_us, vars, slots);
                if !x.is_finite() || !min.is_finite() || !max.is_finite() {
                    return f64::NAN;
                }
                let (a, b) = if min <= max { (min, max) } else { (max, min) };
                x.clamp(a, b)
            }
            Node::If(cond, then_node, else_node) => {
                let c = cond.eval(t_us, vars, slots);
                if !c.is_finite() {
                    return f64::NAN;
                }
                if c != 0.0 {
                    then_node.eval(t_us, vars, slots)
                } else {
                    else_node.eval(t_us, vars, slots)
                }
            }
            Node::Lp { inner, alpha, slot } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    // Keep the filter's memory clean; this sample is a gap.
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Lp(prev) => {
                        let next = *prev + alpha * (sample - *prev);
                        *prev = next;
                        next
                    }
                    other => {
                        *other = SlotState::Lp(sample);
                        sample
                    }
                }
            }
            Node::Sma {
                inner,
                window,
                slot,
            } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Sma { buf, sum } => {
                        buf.push_back(sample);
                        *sum += sample;
                        if buf.len() > *window {
                            if let Some(old) = buf.pop_front() {
                                *sum -= old;
                            }
                        }
                        *sum / buf.len() as f64
                    }
                    other => {
                        let mut buf = VecDeque::with_capacity(*window);
                        buf.push_back(sample);
                        *other = SlotState::Sma { buf, sum: sample };
                        sample
                    }
                }
            }
            Node::Delta { inner, slot } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Delta(prev) => {
                        let diff = sample - *prev;
                        *prev = sample;
                        diff
                    }
                    other => {
                        *other = SlotState::Delta(sample);
                        0.0
                    }
                }
            }
            Node::Deriv { inner, slot } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Deriv {
                        prev_t,
                        prev_x,
                        last_rate,
                    } => {
                        if t_us > *prev_t {
                            let dt_s = (t_us - *prev_t) as f64 / 1_000_000.0;
                            let rate = (sample - *prev_x) / dt_s;
                            *prev_t = t_us;
                            *prev_x = sample;
                            *last_rate = rate;
                            rate
                        } else {
                            *prev_x = sample;
                            *last_rate
                        }
                    }
                    other => {
                        *other = SlotState::Deriv {
                            prev_t: t_us,
                            prev_x: sample,
                            last_rate: 0.0,
                        };
                        0.0
                    }
                }
            }
            Node::Integ { inner, slot } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Integ {
                        prev_t,
                        prev_x,
                        acc,
                    } => {
                        if t_us > *prev_t {
                            let dt_s = (t_us - *prev_t) as f64 / 1_000_000.0;
                            *acc += 0.5 * (*prev_x + sample) * dt_s;
                            *prev_t = t_us;
                            *prev_x = sample;
                        } else {
                            *prev_x = sample;
                        }
                        *acc
                    }
                    other => {
                        *other = SlotState::Integ {
                            prev_t: t_us,
                            prev_x: sample,
                            acc: 0.0,
                        };
                        0.0
                    }
                }
            }
            Node::Rotary {
                clicks,
                dir,
                count,
                sts,
                cw,
                ccw,
                step,
                init,
                slot,
            } => {
                let c_val = clicks.eval(t_us, vars, slots);
                let d_val = dir.eval(t_us, vars, slots);
                let cnt_val = count.eval(t_us, vars, slots);
                let s_val = sts.eval(t_us, vars, slots);
                let all_finite = c_val.is_finite()
                    && d_val.is_finite()
                    && cnt_val.is_finite()
                    && s_val.is_finite();
                match &mut slots[*slot] {
                    SlotState::Rotary { prev_count, acc } => {
                        if !all_finite {
                            return *acc;
                        }
                        if (cnt_val - *prev_count).abs() > 1e-9 {
                            *prev_count = cnt_val;
                            if s_val != 0.0 {
                                let dir_sign = if (d_val - *cw).abs() <= 1e-9 {
                                    1.0
                                } else if (d_val - *ccw).abs() <= 1e-9 {
                                    -1.0
                                } else {
                                    0.0
                                };
                                *acc += dir_sign * c_val * *step;
                            }
                        }
                        *acc
                    }
                    other => {
                        if !all_finite {
                            return f64::NAN;
                        }
                        *other = SlotState::Rotary {
                            prev_count: cnt_val,
                            acc: *init,
                        };
                        *init
                    }
                }
            }
            Node::Unwrap {
                inner,
                modulus,
                slot,
            } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return sample;
                }
                match &mut slots[*slot] {
                    SlotState::Unwrap { prev_raw, acc } => {
                        let mut diff = sample - *prev_raw;
                        let half = 0.5 * *modulus;
                        if diff > half || diff <= -half {
                            diff -= (diff / *modulus).round() * *modulus;
                        }
                        *prev_raw = sample;
                        *acc += diff;
                        *acc
                    }
                    other => {
                        *other = SlotState::Unwrap {
                            prev_raw: sample,
                            acc: sample,
                        };
                        sample
                    }
                }
            }
            Node::Count { cond, reset, slot } => {
                let c_val = cond.eval(t_us, vars, slots);
                let r_val = reset
                    .as_deref()
                    .map(|node| node.eval(t_us, vars, slots))
                    .unwrap_or(0.0);
                if !c_val.is_finite() || !r_val.is_finite() {
                    return match &slots[*slot] {
                        SlotState::Count { total, .. } => *total,
                        _ => f64::NAN,
                    };
                }
                let high = c_val != 0.0;
                let rst = r_val != 0.0;
                match &mut slots[*slot] {
                    SlotState::Count { prev_high, total } => {
                        if rst {
                            *total = 0.0;
                            *prev_high = high;
                        } else {
                            if high && !*prev_high {
                                *total += 1.0;
                            }
                            *prev_high = high;
                        }
                        *total
                    }
                    other => {
                        *other = SlotState::Count {
                            prev_high: high,
                            total: 0.0,
                        };
                        0.0
                    }
                }
            }
            Node::Held { cond, slot } => {
                let c_val = cond.eval(t_us, vars, slots);
                if !c_val.is_finite() {
                    return f64::NAN;
                }
                let high = c_val != 0.0;
                match &mut slots[*slot] {
                    SlotState::Held { active_since_us } => {
                        if high {
                            if let Some(start) = *active_since_us {
                                t_us.saturating_sub(start) as f64 / 1_000_000.0
                            } else {
                                *active_since_us = Some(t_us);
                                0.0
                            }
                        } else {
                            *active_since_us = None;
                            0.0
                        }
                    }
                    other => {
                        *other = SlotState::Held {
                            active_since_us: high.then_some(t_us),
                        };
                        0.0
                    }
                }
            }
            Node::Debounce { cond, sec, slot } => {
                let c_val = cond.eval(t_us, vars, slots);
                if !c_val.is_finite() {
                    return match &slots[*slot] {
                        SlotState::Debounce { output, .. } => {
                            if *output {
                                1.0
                            } else {
                                0.0
                            }
                        }
                        _ => f64::NAN,
                    };
                }
                let high = c_val != 0.0;
                match &mut slots[*slot] {
                    SlotState::Debounce {
                        output,
                        pending_since_us,
                    } => {
                        if high == *output {
                            *pending_since_us = None;
                        } else {
                            let since = *pending_since_us.get_or_insert(t_us);
                            let elapsed_s = t_us.saturating_sub(since) as f64 / 1_000_000.0;
                            if elapsed_s + 1e-12 >= *sec {
                                *output = high;
                                *pending_since_us = None;
                            }
                        }
                        if *output {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    other => {
                        *other = SlotState::Debounce {
                            output: high,
                            pending_since_us: None,
                        };
                        if high {
                            1.0
                        } else {
                            0.0
                        }
                    }
                }
            }
            Node::Hyst {
                inner,
                lo,
                hi,
                slot,
            } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return match &slots[*slot] {
                        SlotState::Hyst(state) => {
                            if *state {
                                1.0
                            } else {
                                0.0
                            }
                        }
                        _ => f64::NAN,
                    };
                }
                match &mut slots[*slot] {
                    SlotState::Hyst(state) => {
                        if sample >= *hi {
                            *state = true;
                        } else if sample <= *lo {
                            *state = false;
                        }
                        if *state {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    other => {
                        let state = sample >= *hi;
                        *other = SlotState::Hyst(state);
                        if state {
                            1.0
                        } else {
                            0.0
                        }
                    }
                }
            }
            Node::Latch { set, reset, slot } => {
                let s_val = set.eval(t_us, vars, slots);
                let r_val = reset.eval(t_us, vars, slots);
                if !s_val.is_finite() || !r_val.is_finite() {
                    return match &slots[*slot] {
                        SlotState::Latch(state) => {
                            if *state {
                                1.0
                            } else {
                                0.0
                            }
                        }
                        _ => f64::NAN,
                    };
                }
                let s = s_val != 0.0;
                let r = r_val != 0.0;
                match &mut slots[*slot] {
                    SlotState::Latch(state) => {
                        if r {
                            *state = false;
                        } else if s {
                            *state = true;
                        }
                        if *state {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    other => {
                        let state = !r && s;
                        *other = SlotState::Latch(state);
                        if state {
                            1.0
                        } else {
                            0.0
                        }
                    }
                }
            }
            Node::Edge { cond, rising, slot } => {
                let c_val = cond.eval(t_us, vars, slots);
                if !c_val.is_finite() {
                    return f64::NAN;
                }
                let high = c_val != 0.0;
                match &mut slots[*slot] {
                    SlotState::Edge(prev) => {
                        let fired = if *rising {
                            high && !*prev
                        } else {
                            *prev && !high
                        };
                        *prev = high;
                        if fired {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    other => {
                        *other = SlotState::Edge(high);
                        0.0
                    }
                }
            }
            Node::Bit {
                inner,
                shift,
                width,
            } => {
                let sample = inner.eval(t_us, vars, slots);
                if !sample.is_finite() {
                    return f64::NAN;
                }
                let raw = (sample.trunc() as i64) as u64;
                let mask = (1u64 << *width) - 1;
                ((raw >> *shift) & mask) as f64
            }
        }
    }
}

fn cmp_num(a: f64, b: f64, f: impl FnOnce(f64, f64) -> bool) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::NAN
    } else if f(a, b) {
        1.0
    } else {
        0.0
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
    names: Vec<String>,
    state_slots: usize,
    full_history: bool,
}

impl<'a> Parser<'a> {
    fn alloc_slot(&mut self) -> usize {
        let slot = self.state_slots;
        self.state_slots += 1;
        slot
    }

    fn parse_or(&mut self) -> Result<Node> {
        let mut node = self.parse_and()?;
        loop {
            self.skip();
            if self.peek2() == Some((b'|', b'|')) {
                self.pos += 2;
                let right = self.parse_and()?;
                node = Node::Binary(BinOp::Or, Box::new(node), Box::new(right));
            } else {
                break;
            }
        }
        Ok(node)
    }

    fn parse_and(&mut self) -> Result<Node> {
        let mut node = self.parse_cmp()?;
        loop {
            self.skip();
            if self.peek2() == Some((b'&', b'&')) {
                self.pos += 2;
                let right = self.parse_cmp()?;
                node = Node::Binary(BinOp::And, Box::new(node), Box::new(right));
            } else {
                break;
            }
        }
        Ok(node)
    }

    fn parse_cmp(&mut self) -> Result<Node> {
        let mut node = self.parse_expr()?;
        loop {
            self.skip();
            let (op, len) = match self.peek2() {
                Some((b'=', b'=')) => (BinOp::Eq, 2),
                Some((b'!', b'=')) => (BinOp::Ne, 2),
                Some((b'<', b'=')) => (BinOp::Le, 2),
                Some((b'>', b'=')) => (BinOp::Ge, 2),
                _ => match self.peek() {
                    Some(b'<') => (BinOp::Lt, 1),
                    Some(b'>') => (BinOp::Gt, 1),
                    _ => break,
                },
            };
            self.pos += len;
            let right = self.parse_expr()?;
            node = Node::Binary(op, Box::new(node), Box::new(right));
        }
        Ok(node)
    }

    fn parse_expr(&mut self) -> Result<Node> {
        let mut node = self.parse_term()?;
        loop {
            self.skip();
            let op = match self.peek() {
                Some(b'+') => BinOp::Add,
                Some(b'-') => BinOp::Sub,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_term()?;
            node = Node::Binary(op, Box::new(node), Box::new(right));
        }
        Ok(node)
    }

    fn parse_term(&mut self) -> Result<Node> {
        let mut node = self.parse_unary()?;
        loop {
            self.skip();
            let op = match self.peek() {
                Some(b'*') => BinOp::Mul,
                Some(b'/') => BinOp::Div,
                Some(b'%') => BinOp::Rem,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_unary()?;
            node = Node::Binary(op, Box::new(node), Box::new(right));
        }
        Ok(node)
    }

    fn parse_unary(&mut self) -> Result<Node> {
        self.skip();
        match self.peek() {
            Some(b'-') => {
                self.pos += 1;
                Ok(Node::Neg(Box::new(self.parse_unary()?)))
            }
            Some(b'+') => {
                self.pos += 1;
                self.parse_unary()
            }
            Some(b'!') if self.peek2() != Some((b'!', b'=')) => {
                self.pos += 1;
                Ok(Node::Not(Box::new(self.parse_unary()?)))
            }
            _ => self.parse_pow(),
        }
    }

    fn parse_pow(&mut self) -> Result<Node> {
        let base = self.parse_primary()?;
        self.skip();
        if self.peek() == Some(b'^') {
            self.pos += 1;
            let exp = self.parse_unary()?;
            return Ok(Node::Binary(BinOp::Pow, Box::new(base), Box::new(exp)));
        }
        Ok(base)
    }

    fn parse_primary(&mut self) -> Result<Node> {
        self.skip();
        if self.peek() == Some(b'(') {
            self.pos += 1;
            let node = self.parse_or()?;
            self.expect_close()?;
            return Ok(node);
        }
        if self
            .peek()
            .is_some_and(|byte| byte.is_ascii_digit() || byte == b'.')
        {
            return self.parse_number();
        }
        let name = self.parse_ident()?;
        self.skip();
        if self.peek() == Some(b'(') {
            self.pos += 1;
            return self.parse_call(&name);
        }
        let index = match self.names.iter().position(|seen| *seen == name) {
            Some(index) => index,
            None => {
                self.names.push(name);
                self.names.len() - 1
            }
        };
        Ok(Node::Var(index))
    }

    fn parse_call(&mut self, name: &str) -> Result<Node> {
        let unary = match name {
            "abs" => Some(UnaryFn::Abs),
            "sqrt" => Some(UnaryFn::Sqrt),
            "round" => Some(UnaryFn::Round),
            "floor" => Some(UnaryFn::Floor),
            "ceil" => Some(UnaryFn::Ceil),
            "sign" => Some(UnaryFn::Sign),
            "sin" => Some(UnaryFn::Sin),
            "cos" => Some(UnaryFn::Cos),
            "tan" => Some(UnaryFn::Tan),
            "exp" => Some(UnaryFn::Exp),
            "ln" => Some(UnaryFn::Ln),
            "log10" => Some(UnaryFn::Log10),
            _ => None,
        };
        if let Some(func) = unary {
            let inner = self.parse_or()?;
            self.expect_close()?;
            return Ok(Node::Unary(func, Box::new(inner)));
        }
        match name {
            "pow" | "atan2" | "hypot" => {
                let a = self.parse_or()?;
                self.expect_comma(name)?;
                let b = self.parse_or()?;
                self.expect_close()?;
                let op = match name {
                    "pow" => BinOp::Pow,
                    "atan2" => BinOp::Atan2,
                    _ => BinOp::Hypot,
                };
                Ok(Node::Binary(op, Box::new(a), Box::new(b)))
            }
            "min" | "max" | "avg" => {
                let mut args = vec![self.parse_or()?];
                loop {
                    self.skip();
                    if self.peek() == Some(b',') {
                        self.pos += 1;
                        args.push(self.parse_or()?);
                    } else {
                        break;
                    }
                }
                if args.len() < 2 {
                    return Err(Error::invalid(format!(
                        "{name}() needs at least 2 arguments"
                    )));
                }
                self.expect_close()?;
                let func = match name {
                    "min" => VariadicFn::Min,
                    "max" => VariadicFn::Max,
                    _ => VariadicFn::Avg,
                };
                Ok(Node::Variadic(func, args))
            }
            "clamp" => {
                let val = self.parse_or()?;
                self.expect_comma("clamp")?;
                let lo = self.parse_or()?;
                self.expect_comma("clamp")?;
                let hi = self.parse_or()?;
                self.expect_close()?;
                Ok(Node::Clamp(Box::new(val), Box::new(lo), Box::new(hi)))
            }
            "if" => {
                let cond = self.parse_or()?;
                self.expect_comma("if")?;
                let then_node = self.parse_or()?;
                self.expect_comma("if")?;
                let else_node = self.parse_or()?;
                self.expect_close()?;
                Ok(Node::If(
                    Box::new(cond),
                    Box::new(then_node),
                    Box::new(else_node),
                ))
            }
            "lp" => {
                let inner = self.parse_or()?;
                self.skip();
                if self.peek() != Some(b',') {
                    return Err(Error::invalid("lp(signal, alpha) needs a comma"));
                }
                self.pos += 1;
                let alpha = self.parse_const_number("lp alpha")?;
                if !(0.0..=1.0).contains(&alpha) {
                    return Err(Error::invalid("lp alpha must be between 0 and 1"));
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Lp {
                    inner: Box::new(inner),
                    alpha,
                    slot,
                })
            }
            "sma" => {
                let inner = self.parse_or()?;
                self.expect_comma("sma")?;
                let n = self.parse_const_number("sma window")?;
                if !n.is_finite() || n.fract() != 0.0 || n < 1.0 || n > MAX_SMA_WINDOW as f64 {
                    return Err(Error::invalid(format!(
                        "sma window must be an integer between 1 and {MAX_SMA_WINDOW}"
                    )));
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Sma {
                    inner: Box::new(inner),
                    window: n as usize,
                    slot,
                })
            }
            "delta" => {
                let inner = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Delta {
                    inner: Box::new(inner),
                    slot,
                })
            }
            "deriv" => {
                let inner = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Deriv {
                    inner: Box::new(inner),
                    slot,
                })
            }
            "integ" => {
                let inner = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Integ {
                    inner: Box::new(inner),
                    slot,
                })
            }
            "rotary" => {
                let clicks = self.parse_or()?;
                self.expect_comma("rotary")?;
                let dir = self.parse_or()?;
                self.expect_comma("rotary")?;
                let count = self.parse_or()?;
                self.expect_comma("rotary")?;
                let sts = self.parse_or()?;
                let mut cw = 1.0;
                let mut ccw = 2.0;
                let mut step = 1.0;
                let mut init = 0.0;
                self.skip();
                if self.peek() == Some(b',') {
                    self.pos += 1;
                    cw = self.parse_const_number("rotary cw")?;
                    self.expect_comma("rotary")?;
                    ccw = self.parse_const_number("rotary ccw")?;
                    self.skip();
                    if self.peek() == Some(b',') {
                        self.pos += 1;
                        step = self.parse_const_number("rotary step")?;
                        self.skip();
                        if self.peek() == Some(b',') {
                            self.pos += 1;
                            init = self.parse_const_number("rotary init")?;
                        }
                    }
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Rotary {
                    clicks: Box::new(clicks),
                    dir: Box::new(dir),
                    count: Box::new(count),
                    sts: Box::new(sts),
                    cw,
                    ccw,
                    step,
                    init,
                    slot,
                })
            }
            "unwrap" => {
                let inner = self.parse_or()?;
                self.expect_comma("unwrap")?;
                let modulus = self.parse_const_number("unwrap modulus")?;
                if !modulus.is_finite() || modulus <= 0.0 {
                    return Err(Error::invalid("unwrap modulus must be greater than 0"));
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Unwrap {
                    inner: Box::new(inner),
                    modulus,
                    slot,
                })
            }
            "count" => {
                let cond = self.parse_or()?;
                self.skip();
                let reset = if self.peek() == Some(b',') {
                    self.pos += 1;
                    Some(Box::new(self.parse_or()?))
                } else {
                    None
                };
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Count {
                    cond: Box::new(cond),
                    reset,
                    slot,
                })
            }
            "held" => {
                let cond = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Held {
                    cond: Box::new(cond),
                    slot,
                })
            }
            "debounce" => {
                let cond = self.parse_or()?;
                self.expect_comma("debounce")?;
                let sec = self.parse_const_number("debounce seconds")?;
                if !sec.is_finite() || sec < 0.0 {
                    return Err(Error::invalid("debounce seconds must be >= 0"));
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Debounce {
                    cond: Box::new(cond),
                    sec,
                    slot,
                })
            }
            "hyst" => {
                let inner = self.parse_or()?;
                self.expect_comma("hyst")?;
                let lo = self.parse_const_number("hyst lo")?;
                self.expect_comma("hyst")?;
                let hi = self.parse_const_number("hyst hi")?;
                if !lo.is_finite() || !hi.is_finite() || lo >= hi {
                    return Err(Error::invalid("hyst requires lo < hi"));
                }
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Hyst {
                    inner: Box::new(inner),
                    lo,
                    hi,
                    slot,
                })
            }
            "latch" => {
                let set = self.parse_or()?;
                self.expect_comma("latch")?;
                let reset = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                self.full_history = true;
                Ok(Node::Latch {
                    set: Box::new(set),
                    reset: Box::new(reset),
                    slot,
                })
            }
            "rising" | "falling" => {
                let cond = self.parse_or()?;
                self.expect_close()?;
                let slot = self.alloc_slot();
                Ok(Node::Edge {
                    cond: Box::new(cond),
                    rising: name == "rising",
                    slot,
                })
            }
            "bit" => {
                let inner = self.parse_or()?;
                self.expect_comma("bit")?;
                let shift = self.parse_const_number("bit index")?;
                if !shift.is_finite() || shift.fract() != 0.0 || !(0.0..=52.0).contains(&shift) {
                    return Err(Error::invalid("bit index must be an integer between 0 and 52"));
                }
                self.skip();
                let width = if self.peek() == Some(b',') {
                    self.pos += 1;
                    let w = self.parse_const_number("bit width")?;
                    if !w.is_finite() || w.fract() != 0.0 || !(1.0..=52.0).contains(&w) {
                        return Err(Error::invalid(
                            "bit width must be an integer between 1 and 52",
                        ));
                    }
                    w as u32
                } else {
                    1
                };
                let shift = shift as u32;
                if shift + width > 53 {
                    return Err(Error::invalid("bit index + width must be <= 53"));
                }
                self.expect_close()?;
                Ok(Node::Bit {
                    inner: Box::new(inner),
                    shift,
                    width,
                })
            }
            _ => Err(Error::invalid(format!(
                "unknown function {name}. Supported: abs, sqrt, pow, min, max, avg, clamp, round, floor, ceil, sign, sin, cos, tan, atan2, exp, ln, log10, hypot, if, bit, lp, sma, delta, deriv, integ, rotary, unwrap, count, held, debounce, hyst, latch, rising, falling."
            ))),
        }
    }

    fn parse_const_number(&mut self, label: &str) -> Result<f64> {
        match self.parse_unary()? {
            Node::Num(value) => Ok(value),
            Node::Neg(inner) => match *inner {
                Node::Num(value) => Ok(-value),
                _ => Err(Error::invalid(format!("{label} must be a number"))),
            },
            _ => Err(Error::invalid(format!("{label} must be a number"))),
        }
    }

    fn parse_number(&mut self) -> Result<Node> {
        let start = self.pos;
        while self
            .peek()
            .is_some_and(|byte| byte.is_ascii_digit() || byte == b'.')
        {
            self.pos += 1;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            let save = self.pos;
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            let exp_start = self.pos;
            while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                self.pos += 1;
            }
            if self.pos == exp_start {
                self.pos = save;
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos]).unwrap_or("");
        let value: f64 = text
            .parse()
            .map_err(|_| Error::invalid(format!("bad number '{text}'")))?;
        if !value.is_finite() {
            return Err(Error::invalid("numbers must be finite"));
        }
        Ok(Node::Num(value))
    }

    fn parse_ident(&mut self) -> Result<String> {
        let start = self.pos;
        let Some(first) = self.peek() else {
            return Err(Error::invalid("math expression ended early"));
        };
        if !(first.is_ascii_alphabetic() || first == b'_') {
            return Err(Error::invalid("expected a signal name"));
        }
        self.pos += 1;
        while self
            .peek()
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'@')
        {
            self.pos += 1;
        }
        Ok(std::str::from_utf8(&self.bytes[start..self.pos])
            .unwrap_or("")
            .to_string())
    }

    fn expect_comma(&mut self, name: &str) -> Result<()> {
        self.skip();
        if self.peek() != Some(b',') {
            return Err(Error::invalid(format!("{name}() needs a comma")));
        }
        self.pos += 1;
        Ok(())
    }

    fn expect_close(&mut self) -> Result<()> {
        self.skip();
        if self.peek() != Some(b')') {
            return Err(Error::invalid("math expression is missing ')'"));
        }
        self.pos += 1;
        Ok(())
    }

    fn skip(&mut self) {
        while self.peek().is_some_and(|byte| byte.is_ascii_whitespace()) {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn peek2(&self) -> Option<(u8, u8)> {
        Some((*self.bytes.get(self.pos)?, *self.bytes.get(self.pos + 1)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subtracts_wheel_speeds_and_filters() {
        let compiled = compile("abs(WheelFL - WheelFR)").unwrap();
        assert_eq!(compiled.dependencies(), ["WheelFL", "WheelFR"]);
        let mut state = Vec::new();
        let value = compiled.eval(&[100.0, 98.5], &mut state).unwrap();
        assert!((value - 1.5).abs() < 1e-9);

        let filtered = compile("lp(EngineRPM, 0.5)").unwrap();
        let mut state = Vec::new();
        assert!((filtered.eval(&[0.0], &mut state).unwrap() - 0.0).abs() < 1e-9);
        let mid = filtered.eval(&[100.0], &mut state).unwrap();
        assert!((mid - 50.0).abs() < 1e-6, "{mid}");
    }

    #[test]
    fn a_zero_divisor_is_a_gap_and_keeps_the_filter_clean() {
        let ratio = compile("lp(Torque / Speed, 0.5)").unwrap();
        assert_eq!(ratio.dependencies(), ["Torque", "Speed"]);
        let mut state = Vec::new();
        assert_eq!(ratio.eval(&[10.0, 5.0], &mut state), Some(2.0));
        assert_eq!(ratio.eval(&[10.0, 0.0], &mut state), None);
        // 2 + 0.5 * (4 - 2): the gap did not reach the filter.
        assert_eq!(ratio.eval(&[10.0, 2.5], &mut state), Some(3.0));
    }

    #[test]
    fn a_repeated_name_is_one_variable() {
        let squared = compile("A * A + B").unwrap();
        assert_eq!(squared.dependencies(), ["A", "B"]);
        assert_eq!(squared.eval(&[3.0, 1.0], &mut Vec::new()), Some(10.0));
    }

    #[test]
    fn series_evaluate_once_every_input_has_a_value() {
        let diff = compile("A - B").unwrap();
        let a = [(0, 1.0), (10, 5.0), (30, 2.0)];
        let b = [(5, 1.0), (20, 4.0)];
        assert_eq!(
            diff.eval_series(&[&a[..], &b[..]]),
            [(5, 0.0), (10, 4.0), (20, 1.0), (30, -2.0)]
        );
    }

    #[test]
    fn rejects_a_trailing_token() {
        let err = compile("WheelFL +").unwrap_err();
        assert!(
            err.to_string().contains("ended") || err.to_string().contains("expected"),
            "{err}"
        );
    }

    #[test]
    fn at_tagged_signal_names_parse_in_math_expressions() {
        let compiled = compile("abs(BrakePressure@1 - BrakePressure@2_1A0)").unwrap();
        assert_eq!(
            compiled.dependencies(),
            ["BrakePressure@1", "BrakePressure@2_1A0"]
        );
        assert_eq!(compiled.eval(&[42.0, 40.5], &mut Vec::new()), Some(1.5));
    }

    #[test]
    fn supports_power_comparisons_logic_and_stateless_functions() {
        let mut s = EvalState::default();
        assert_eq!(
            compile("2 ^ 3 ^ 2").unwrap().eval_at(0, &[], &mut s),
            Some(512.0)
        );
        assert_eq!(
            compile("-2 ^ 2").unwrap().eval_at(0, &[], &mut s),
            Some(-4.0)
        );
        assert_eq!(
            compile("2 ^ -2").unwrap().eval_at(0, &[], &mut s),
            Some(0.25)
        );
        assert_eq!(
            compile("10 % 3").unwrap().eval_at(0, &[], &mut s),
            Some(1.0)
        );
        assert_eq!(
            compile("if(Speed > 0, Torque / Speed, 0)")
                .unwrap()
                .eval_at(0, &[0.0, 100.0], &mut s),
            Some(0.0)
        );
        assert_eq!(
            compile("if(Speed > 0 && Torque >= 50, Torque / Speed, -1)")
                .unwrap()
                .eval_at(0, &[10.0, 50.0], &mut s),
            Some(5.0)
        );
        assert_eq!(
            compile("clamp(A, 0, 100) + min(A, B, 20) + max(A, B) + avg(A, B)")
                .unwrap()
                .eval_at(0, &[120.0, 10.0], &mut s),
            Some(100.0 + 10.0 + 120.0 + 65.0)
        );
        assert_eq!(
            compile("hypot(3, 4) + sqrt(16) + round(2.6) + floor(2.9) + ceil(2.1) + sign(-5)")
                .unwrap()
                .eval_at(0, &[], &mut s),
            Some(5.0 + 4.0 + 3.0 + 2.0 + 3.0 - 1.0)
        );
    }

    #[test]
    fn supports_sma_delta_deriv_and_integ() {
        let a = [
            (0, 0.0),
            (1_000_000, 10.0),
            (2_000_000, 30.0),
            (3_000_000, 30.0),
        ];

        let sma = compile("sma(A, 2)").unwrap();
        assert_eq!(
            sma.eval_series(&[&a[..]]),
            [
                (0, 0.0),
                (1_000_000, 5.0),
                (2_000_000, 20.0),
                (3_000_000, 30.0)
            ]
        );

        let delta = compile("delta(A)").unwrap();
        assert_eq!(
            delta.eval_series(&[&a[..]]),
            [
                (0, 0.0),
                (1_000_000, 10.0),
                (2_000_000, 20.0),
                (3_000_000, 0.0)
            ]
        );

        let deriv = compile("deriv(A)").unwrap();
        assert_eq!(
            deriv.eval_series(&[&a[..]]),
            [
                (0, 0.0),
                (1_000_000, 10.0),
                (2_000_000, 20.0),
                (3_000_000, 0.0)
            ]
        );

        let integ = compile("integ(A)").unwrap();
        // 0..1s: avg 5 * 1s = 5; 1..2s: avg 20 * 1s = 25; 2..3s: avg 30 * 1s = 55
        assert_eq!(
            integ.eval_series(&[&a[..]]),
            [
                (0, 0.0),
                (1_000_000, 5.0),
                (2_000_000, 25.0),
                (3_000_000, 55.0)
            ]
        );
    }

    #[test]
    fn rotary_accumulates_signed_clicks_on_counter_changes_and_ignores_repeats_and_inactive_status()
    {
        // All 4 signals arrive together on each CAN frame of 0x322 ccm_encoder_01:
        // t=0: idle (cnt=0, sts=0, dir=0, clicks=0) -> init (0)
        // t=10: +2 CW (cnt=1, sts=1, dir=1, clicks=2) -> +2
        // t=20: cyclic repeat of same frame (cnt=1) -> still +2 (not double-counted!)
        // t=30: +1 CW (cnt=2, sts=1, dir=1, clicks=1) -> +3
        // t=40: counter change while sts=0 (inactive) -> ignored, still +3
        // t=50: -2 CCW (cnt=15->0 wrap, sts=1, dir=2, clicks=2) -> +1
        // t=60: -3 CCW (cnt=0->1, sts=1, dir=2, clicks=3) -> -2
        let clicks = [
            (0, 0.0),
            (10, 2.0),
            (20, 2.0),
            (30, 1.0),
            (40, 4.0),
            (50, 2.0),
            (60, 3.0),
        ];
        let dir = [
            (0, 0.0),
            (10, 1.0),
            (20, 1.0),
            (30, 1.0),
            (40, 1.0),
            (50, 2.0),
            (60, 2.0),
        ];
        let count = [
            (0, 0.0),
            (10, 1.0),
            (20, 1.0),
            (30, 2.0),
            (40, 15.0),
            (50, 0.0),
            (60, 1.0),
        ];
        let sts = [
            (0, 0.0),
            (10, 1.0),
            (20, 1.0),
            (30, 1.0),
            (40, 0.0),
            (50, 1.0),
            (60, 1.0),
        ];

        let enc =
            compile("rotary(encoder_clicks_1, encoder_dir_1, encoder_count_1, encoder_sts_1)")
                .unwrap();
        assert!(enc.needs_full_history());
        assert_eq!(
            enc.eval_series(&[&clicks[..], &dir[..], &count[..], &sts[..]]),
            [
                (0, 0.0),
                (10, 2.0),
                (20, 2.0),
                (30, 3.0),
                (40, 3.0),
                (50, 1.0),
                (60, -2.0),
            ]
        );

        // Custom step (0.5 degC/click) and initial setpoint (21.0 degC) with 0=CCW, 1=CW
        let dir_binary = [
            (0, 0.0),
            (10, 1.0),
            (20, 1.0),
            (30, 1.0),
            (40, 1.0),
            (50, 0.0),
            (60, 0.0),
        ];
        let temp = compile(
            "rotary(encoder_clicks_1, encoder_dir_1, encoder_count_1, encoder_sts_1, 1, 0, 0.5, 21)",
        )
        .unwrap();
        assert_eq!(
            temp.eval_series(&[&clicks[..], &dir_binary[..], &count[..], &sts[..]]),
            [
                (0, 21.0),
                (10, 22.0),
                (20, 22.0),
                (30, 22.5),
                (40, 22.5),
                (50, 21.5),
                (60, 20.0),
            ]
        );
    }

    #[test]
    fn unwrap_handles_forward_reverse_and_angle_wraps() {
        let cnt = [
            (0, 14.0),
            (10, 15.0),
            (20, 0.0),
            (30, 1.0),
            (40, 0.0),
            (50, 15.0),
        ];
        let u = compile("unwrap(Alive, 16)").unwrap();
        assert!(u.needs_full_history());
        assert_eq!(
            u.eval_series(&[&cnt[..]]),
            [
                (0, 14.0),
                (10, 15.0),
                (20, 16.0),
                (30, 17.0),
                (40, 16.0),
                (50, 15.0),
            ]
        );
        assert!(compile("unwrap(Alive, 0)").is_err());
        assert!(compile("unwrap(Alive, -16)").is_err());
    }

    #[test]
    fn count_rising_falling_and_latch_track_digital_events() {
        let btn = [
            (0, 0.0),
            (10, 1.0),
            (20, 1.0),
            (30, 0.0),
            (40, 1.0),
            (50, 0.0),
            (60, 1.0),
        ];
        let rst = [
            (0, 0.0),
            (10, 0.0),
            (20, 0.0),
            (30, 0.0),
            (40, 0.0),
            (50, 1.0),
            (60, 0.0),
        ];

        let cnt = compile("count(Btn)").unwrap();
        assert!(cnt.needs_full_history());
        assert_eq!(
            cnt.eval_series(&[&btn[..]]),
            [
                (0, 0.0),
                (10, 1.0),
                (20, 1.0),
                (30, 1.0),
                (40, 2.0),
                (50, 2.0),
                (60, 3.0),
            ]
        );

        let cnt_rst = compile("count(Btn, Rst)").unwrap();
        assert_eq!(
            cnt_rst.eval_series(&[&btn[..], &rst[..]]),
            [
                (0, 0.0),
                (10, 1.0),
                (20, 1.0),
                (30, 1.0),
                (40, 2.0),
                (50, 0.0),
                (60, 1.0),
            ]
        );

        let r = compile("rising(Btn)").unwrap();
        assert!(!r.needs_full_history());
        assert_eq!(
            r.eval_series(&[&btn[..]]),
            [
                (0, 0.0),
                (10, 1.0),
                (20, 0.0),
                (30, 0.0),
                (40, 1.0),
                (50, 0.0),
                (60, 1.0),
            ]
        );

        let f = compile("falling(Btn)").unwrap();
        assert_eq!(
            f.eval_series(&[&btn[..]]),
            [
                (0, 0.0),
                (10, 0.0),
                (20, 0.0),
                (30, 1.0),
                (40, 0.0),
                (50, 1.0),
                (60, 0.0),
            ]
        );

        let sr = compile("latch(Btn, Rst)").unwrap();
        assert!(sr.needs_full_history());
        assert_eq!(
            sr.eval_series(&[&btn[..], &rst[..]]),
            [
                (0, 0.0),
                (10, 1.0),
                (20, 1.0),
                (30, 1.0),
                (40, 1.0),
                (50, 0.0),
                (60, 1.0),
            ]
        );
    }

    #[test]
    fn held_debounce_hyst_and_bit_behave_as_expected() {
        let btn = [
            (0, 0.0),
            (100_000, 1.0),
            (150_000, 0.0), // 50 ms glitch -> filtered by 100 ms debounce
            (200_000, 1.0),
            (250_000, 1.0),
            (300_000, 1.0), // 100 ms held -> debounce trips high
            (600_000, 1.0), // 400 ms held
            (700_000, 0.0),
        ];

        let h = compile("held(Btn)").unwrap();
        assert!(h.needs_full_history());
        let held_out = h.eval_series(&[&btn[..]]);
        assert!((held_out[0].1 - 0.0).abs() < 1e-9);
        assert!((held_out[3].1 - 0.0).abs() < 1e-9);
        assert!((held_out[4].1 - 0.05).abs() < 1e-9);
        assert!((held_out[5].1 - 0.1).abs() < 1e-9);
        assert!((held_out[6].1 - 0.4).abs() < 1e-9);
        assert!((held_out[7].1 - 0.0).abs() < 1e-9);

        let deb = compile("debounce(Btn, 0.1)").unwrap();
        assert!(deb.needs_full_history());
        assert_eq!(
            deb.eval_series(&[&btn[..]]),
            [
                (0, 0.0),
                (100_000, 0.0),
                (150_000, 0.0),
                (200_000, 0.0),
                (250_000, 0.0),
                (300_000, 1.0),
                (600_000, 1.0),
                (700_000, 1.0),
            ]
        );
        assert!(compile("debounce(Btn, -0.1)").is_err());

        let temp = [
            (0, 50.0),
            (10, 62.0),
            (20, 55.0),
            (30, 40.0),
            (40, 58.0),
            (50, 60.0),
        ];
        let hy = compile("hyst(Temp, 40, 60)").unwrap();
        assert!(hy.needs_full_history());
        assert_eq!(
            hy.eval_series(&[&temp[..]]),
            [
                (0, 0.0),
                (10, 1.0),
                (20, 1.0),
                (30, 0.0),
                (40, 0.0),
                (50, 1.0),
            ]
        );
        assert!(compile("hyst(Temp, 60, 40)").is_err());

        let b1 = compile("bit(Word, 2)").unwrap();
        assert!(!b1.needs_full_history());
        let mut st = EvalState::default();
        assert_eq!(b1.eval_at(0, &[0b10110 as f64], &mut st), Some(1.0));
        assert_eq!(b1.eval_at(0, &[0b10010 as f64], &mut st), Some(0.0));

        let bf = compile("bit(Word, 1, 3)").unwrap();
        assert_eq!(bf.eval_at(0, &[0b10110 as f64], &mut st), Some(3.0));
        assert!(compile("bit(Word, 53)").is_err());
        assert!(compile("bit(Word, 50, 4)").is_err());
    }
}
