// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  if (err.name === "PrismaClientInitializationError") {
    console.log("Couldn't connect to the database. Is it running?");
  }

  if (err.code === "ECONNREFUSED" && err.port === 5432) {
    console.log("The database connection was refused.  Is your database service running?");
  }

  const statusCode = err.statusCode || 500;
  
  if (statusCode >= 400 && statusCode < 500) {
    console.warn(`WARN: ${err.message}`);
  } else {
    console.error(`ERROR: ${err.message}`);
  }

  res.status(statusCode).json({
    error: statusCode === 500 ? "Internal Server Error" : err.message,
    ...(req.requestId && { requestId: req.requestId }),
  });
};

module.exports = errorHandler;