const Metrics = require('./index')
const { recoveryPath } = require('@overleaf/logger/account-recovery-privacy.js')

function monitor(logger, level = 'debug') {
  return function (req, res, next) {
    const startTime = Date.now()
    req.logger = new RequestLogger(logger, level)
    const { end } = res
    res.end = function (...args) {
      end.apply(this, args)
      const responseTimeMs = Date.now() - startTime
      const requestSize = parseInt(req.headers['content-length'], 10)
      const routePath = getRoutePath(req)

      if (routePath != null) {
        Metrics.timing('http_request', responseTimeMs, null, {
          method: req.method,
          status_code: res.statusCode,
          path: routePath,
        })
        if (requestSize) {
          Metrics.summary('http_request_size_bytes', requestSize, {
            method: req.method,
            status_code: res.statusCode,
            path: routePath,
          })
        }
      }
      req.logger.addFields({ responseTimeMs })
      req.logger.emit(req, res)
    }
    next()
  }
}

function getRoutePath(req) {
  if (req.route && req.route.path != null) {
    return req.route.path
      .toString()
      .replace(/\//g, '_')
      .replace(/:/g, '')
      .slice(1)
  }
  if (req.swagger && req.swagger.apiPath != null) {
    return req.swagger.apiPath
  }
  return null
}

class RequestLogger {
  constructor(logger, level) {
    this._logger = logger
    this._level = level
    this._info = {}
  }

  addFields(fields) {
    Object.assign(this._info, fields)
  }

  setLevel(level) {
    this._level = level
  }

  disable() {
    this._disabled = true
  }

  emit(req, res) {
    if (this._disabled) {
      return
    }
    const url = req.originalUrl || req.url
    const path = recoveryPath(url)
    if (path) {
      // Request/error fields can contain raw request bodies or exception
      // values. On these routes emit only an explicit metadata projection.
      this._logger[this._level](
        {
          req: {
            method: req.method,
            url: path,
            ip: req.ip,
            headers: {
              'user-agent': req.headers?.['user-agent'],
              'content-length': req.headers?.['content-length'],
            },
          },
          res: { statusCode: res.statusCode },
          responseTimeMs: this._info.responseTimeMs,
        },
        '%s %s',
        req.method,
        path
      )
      return
    }
    this.addFields({ req, res })
    this._logger[this._level](this._info, '%s %s', req.method, url)
  }
}

module.exports = { monitor, RequestLogger, getRoutePath }
